import { artisanInputTotal, getArtisanMaterialMode, usesWorstCaseRounding } from '../../utils/artisan-material-mode.js';
import { INVENTORY_LOCATION } from '../../utils/inventory-reservations.js';

/**
 * Task plans ordered so one whose item another plan needs comes before that plan.
 *
 * A task's own output can supply another task's leg (a Cotton Fabric task beside a Cotton Hat task), but only
 * to a leg reached after it. Plans that do not feed each other keep their order.
 * @param {Array<Object>} plans - Root plan nodes, one per task
 * @returns {Array<Object>} The same nodes, producers first
 */
export function producersFirst(plans) {
    const list = (plans || []).filter(Boolean);
    const itemsUnder = (node, found = new Set()) => {
        for (const child of node.children || []) {
            if (child?.itemHrid) found.add(child.itemHrid);
            if (child) itemsUnder(child, found);
        }
        return found;
    };
    const needs = new Map(list.map((plan) => [plan, itemsUnder(plan)]));
    const ordered = [];
    const seen = new Set();
    const visit = (plan) => {
        if (seen.has(plan)) return;
        seen.add(plan);
        for (const other of list) if (other.itemHrid && needs.get(plan).has(other.itemHrid)) visit(other);
        ordered.push(plan);
    };
    for (const plan of list) visit(plan);
    return ordered;
}

/**
 * Reconcile repeated plan branches against earlier planned output and, when
 * supplied, the player's unenhanced bag inventory. These stock sources remain
 * separate; buy quantities reflect material still needed and child actions are
 * sized to the remaining work.
 *
 * @param {Object} plan - A node from the crafting plan calculator
 * @param {Object} [options]
 * @param {Array<Object>} [options.inventory] - Effective inventory rows available to the plan
 * @returns {Object} A shallowly rebuilt plan tree with shared production applied
 */
export function normalizePlannedSurplus(plan, { inventory = [] } = {}) {
    // Keep physical stock separate from output produced by this plan. Both can
    // satisfy a later leg, but only planned output may reduce a later buy after
    // the player has committed the initial inventory to an earlier craft.
    const ownedStock = new Map();
    for (const row of Array.isArray(inventory) ? inventory : []) {
        if (!row?.itemHrid || row.enhancementLevel) continue;
        if (row.itemLocationHrid && row.itemLocationHrid !== INVENTORY_LOCATION) continue;
        ownedStock.set(row.itemHrid, (ownedStock.get(row.itemHrid) || 0) + (row.count || 0));
    }
    const plannedStock = new Map();
    const plannedSources = new Map();
    // What a merged group's own tasks make. Another task's leg may use it, but another task may not: each task
    // still owes all its actions
    const taskOutput = new Map();
    const artisanMode = getArtisanMaterialMode();

    function addPlannedStock(itemHrid, quantity, stepKey) {
        if (!(quantity > 0)) return;
        plannedStock.set(itemHrid, (plannedStock.get(itemHrid) || 0) + quantity);
        if (!stepKey) return;
        const sources = plannedSources.get(itemHrid) || [];
        sources.push({ quantity, stepKey });
        plannedSources.set(itemHrid, sources);
    }

    function usePlannedStock(itemHrid, quantity) {
        const sources = plannedSources.get(itemHrid) || [];
        let remaining = Math.min(plannedStock.get(itemHrid) || 0, quantity);
        const used = remaining;
        const dependencies = new Set();
        for (const source of sources) {
            if (!(remaining > 0)) break;
            const fromSource = Math.min(source.quantity, remaining);
            source.quantity -= fromSource;
            remaining -= fromSource;
            if (fromSource > 0) dependencies.add(source.stepKey);
        }
        const left = Math.max(0, (plannedStock.get(itemHrid) || 0) - used);
        if (left > 0) plannedStock.set(itemHrid, left);
        else plannedStock.delete(itemHrid);
        const availableSources = sources.filter((source) => source.quantity > 0);
        if (availableSources.length > 0) plannedSources.set(itemHrid, availableSources);
        else plannedSources.delete(itemHrid);
        return { used, dependencies: [...dependencies] };
    }

    function useTaskOutput(itemHrid, quantity) {
        const made = taskOutput.get(itemHrid);
        if (!made || !(quantity > 0)) return { used: 0, dependencies: [] };
        const used = Math.min(made.quantity, quantity);
        made.quantity -= used;
        return { used, dependencies: used > 0 && made.stepKey ? [made.stepKey] : [] };
    }

    // `isTaskRoot`: a merged group's own task, whose actions are owed whatever the bag or another task holds
    function normalize(node, isRoot = false, quantityOverride, isTaskRoot = false) {
        if (!node) return null;
        const quantity = quantityOverride !== undefined ? quantityOverride : node.quantity;

        if (node.strategy === 'buy') {
            if (node.itemHrid === '/items/coin' || !(quantity > 0)) return { ...node, quantity, children: [] };
            const owned = isTaskRoot ? 0 : ownedStock.get(node.itemHrid) || 0;
            const usedOwned = Math.min(owned, quantity);
            if (usedOwned > 0) ownedStock.set(node.itemHrid, owned - usedOwned);
            const fromTask = useTaskOutput(node.itemHrid, quantity - usedOwned);
            const afterOwned = quantity - usedOwned - fromTask.used;
            const planned = usePlannedStock(node.itemHrid, afterOwned);
            const dependencies = [...new Set([...fromTask.dependencies, ...planned.dependencies])];
            const remaining = afterOwned - planned.used;
            return {
                ...node,
                quantity: remaining,
                totalCost: Number.isFinite(node.unitCost) ? node.unitCost * remaining : node.totalCost,
                ...(dependencies.length > 0 ? { plannedDependencies: dependencies } : {}),
                children: [],
            };
        }

        let remaining = quantity;
        let actionsForRemainder = null;
        let plannedDependencies = [];
        let demand = quantity;
        if (!isRoot && quantity > 0) {
            const owned = isTaskRoot ? 0 : ownedStock.get(node.itemHrid) || 0;
            const usedOwned = Math.min(owned, quantity);
            if (usedOwned > 0) ownedStock.set(node.itemHrid, owned - usedOwned);
            const fromTask = isTaskRoot
                ? { used: 0, dependencies: [] }
                : useTaskOutput(node.itemHrid, quantity - usedOwned);
            // The task's own step already lists these units
            demand = quantity - fromTask.used;
            const afterOwned = demand - usedOwned;
            const planned = usePlannedStock(node.itemHrid, afterOwned);
            plannedDependencies = [...new Set([...fromTask.dependencies, ...planned.dependencies])];
            remaining = afterOwned - planned.used;
            if (!(remaining > 0)) {
                return {
                    ...node,
                    quantity,
                    actionsNeeded: 0,
                    stepCount: demand,
                    ...(plannedDependencies.length > 0 ? { plannedDependencies } : {}),
                    children: [],
                };
            }

            if (node.outputCount > 0) {
                actionsForRemainder = Math.ceil(remaining / node.outputCount);
                const surplus = actionsForRemainder * node.outputCount - remaining;
                if (surplus > 0) addPlannedStock(node.itemHrid, surplus, node.actionHrid && `craft:${node.actionHrid}`);
            } else if (node.actionsNeeded > 0) {
                actionsForRemainder = Math.ceil(node.actionsNeeded * (remaining / quantity));
            }
        }

        const children = [];
        const isGroup = node.strategy === 'group' && isRoot;
        for (const child of isGroup ? producersFirst(node.children) : node.children || []) {
            let childQuantity = child.quantity;
            if (actionsForRemainder !== null && child.craftInputMeta) {
                const { countPerAction, artisanBonus, noProcBonus } = child.craftInputMeta;
                // Worst-case rounding bills a craft that did not proc: the same bonus the plan itself sized
                // this input with, or the list here would be shorter than the Buy button's
                const billed =
                    usesWorstCaseRounding(artisanMode, actionsForRemainder) && noProcBonus !== undefined
                        ? noProcBonus
                        : artisanBonus;
                childQuantity = artisanInputTotal(countPerAction, billed, actionsForRemainder, artisanMode);
            } else if (actionsForRemainder !== null && child.isUpgradeItem) {
                childQuantity = actionsForRemainder;
            } else if (actionsForRemainder !== null && node.actionsNeeded > 0) {
                childQuantity = child.quantity * (actionsForRemainder / node.actionsNeeded);
            }

            // In a merged task group the immediate children are task targets;
            // bag stock cannot cancel actions the task itself still owes.
            const normalizedChild = normalize(child, false, childQuantity, isGroup);
            if (normalizedChild) children.push(normalizedChild);
            if (isGroup && child.strategy === 'craft' && child.itemHrid && childQuantity > 0) {
                const made = taskOutput.get(child.itemHrid);
                taskOutput.set(child.itemHrid, {
                    quantity: (made?.quantity || 0) + childQuantity,
                    stepKey: child.actionHrid ? `craft:${child.actionHrid}` : null,
                });
            }
        }

        return {
            ...node,
            quantity,
            ...(actionsForRemainder !== null ? { actionsNeeded: actionsForRemainder } : {}),
            ...(!isRoot && quantity > 0 ? { stepCount: demand } : {}),
            ...(plannedDependencies.length > 0 ? { plannedDependencies } : {}),
            children,
        };
    }

    return normalize(plan, true);
}
