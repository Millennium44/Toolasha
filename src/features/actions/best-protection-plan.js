/**
 * The best protection plan for an enhancing panel whose protection is not set.
 *
 * The Missing Mats bill, the "E" button and the plan summary box all resolve an empty protection slot (or a
 * Protect From Level of 0) through this one module, so the route one bills is the route another fills and
 * shows. The plan is the optimal strategy of `calculateEnhancementPath`, in one of two shapes:
 *
 * - `single`: one item taken to the target with one Protect From level and one protection item.
 * - `mirror`: the item is built from several smaller copies joined by Philosopher's Mirrors. Each copy is built
 *   from +0 with its own Protect From level; the bill is the copies' materials and protection, the mirrors and
 *   the +0 copies. Copies the player already holds at a leaf's exact level cover that leaf.
 *
 * A mirror route is planned only for an item at +0: from a higher level the plan cannot say how the held item
 * fits the route, so the best route without mirrors stands in and the hover says so.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import {
    calculateEnhancementPath,
    compareProtectionCosts,
    getCheapestProtectionPrice,
} from '../enhancement/tooltip-enhancement.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import { formatKMB } from '../../utils/formatters.js';
import { goalPlanner } from '../../utils/bundle-bridge.js';
import { INVENTORY_LOCATION, effectiveInventory } from '../../utils/inventory-reservations.js';
import {
    calculateEnhancementMaterialRequirements,
    calculateEnhancementWholeAttempts,
    unclaimedBoughtCount,
} from '../../utils/material-calculator.js';

/** Setting id: plan for the best protection when none is set */
export const PLAN_BEST_PROTECTION_SETTING = 'enhanceSim_planBestProtection';

/** The reservation owner the Missing Mats bill claims stock under: the others read holdings as that owner does */
export const MISSING_MATS_OWNER = 'missingMats';

const MIRROR_HRID = '/items/philosophers_mirror';
const EPS = 1e-9;

/**
 * Whether the player's protection choice is missing, so the best plan stands in for it.
 * A Philosopher's Mirror in the slot is the player's own (different) route and is never replaced.
 * @param {string|null} protectionItemHrid - Item in the protection slot
 * @param {number} protectFromLevel - Protect From Level input (0 when empty)
 * @returns {boolean} True when the slot is empty or Protect From reads 0
 */
export function isProtectionUnset(protectionItemHrid, protectFromLevel) {
    if (protectionItemHrid === MIRROR_HRID) return false;
    return !protectionItemHrid || !protectFromLevel;
}

function effectiveProtectFrom(protectFrom, level) {
    return protectFrom >= 2 && protectFrom <= level ? protectFrom : 0;
}

function nameOf(hrid) {
    return (
        dataManager.getInitClientData()?.itemDetailMap?.[hrid]?.name ||
        String(hrid || '')
            .split('/')
            .pop()
            .replace(/_/g, ' ')
    );
}

/**
 * @param {string} itemHrid - Item being enhanced
 * @param {number} targetLevel - Target level (1-20)
 * @param {{startLevel?: number}} [options] - `startLevel` is the item's level on the panel (default 0)
 * @returns {Object|null} The plan, or null when the setting is off or no plan with a usable protection item
 *   could be worked out. `route` is `'single'` (protectFrom, protectionItemHrid, `mirrorSkipped` when the best
 *   overall plan uses mirrors but this item is above +0) or `'mirror'` (leaves, mirrorCount, bill)
 */
export function resolveBestProtectionPlan(itemHrid, targetLevel, { startLevel = 0 } = {}) {
    if (!config.getSetting(PLAN_BEST_PROTECTION_SETTING)) return null;
    try {
        const path = calculateEnhancementPath(itemHrid, targetLevel, getEnhancingParams());
        const strategy = path?.optimalStrategy;
        if (!strategy) return null;

        // A line priced from a craft cost with an unpriced ingredient is a lower bound, not a quote
        const partials = path.inputPartials || {};
        const linePartial = (line) => {
            if (line.partial) return true;
            if (line.kind === 'material') return Boolean(partials.materials);
            if (line.kind === 'mirror') return Boolean(partials.mirror);
            if (line.kind === 'protection') return Boolean(partials.protection);
            if (line.kind === 'base') {
                return Boolean(
                    strategy.copyItemHrid && line.itemHrid === strategy.copyItemHrid ? partials.copy : partials.base
                );
            }
            return false;
        };
        const bill = (Array.isArray(strategy.materialBill) ? strategy.materialBill : []).map((line) => ({
            ...line,
            partial: linePartial(line),
        }));
        const unitPrices = {};
        for (const line of bill) {
            if (!unitPrices[line.itemHrid]) unitPrices[line.itemHrid] = { unitPrice: line.unitPrice || 0 };
            if (line.partial) unitPrices[line.itemHrid].partial = true;
        }

        if (
            strategy.usedMirror &&
            startLevel === 0 &&
            Array.isArray(strategy.consumedItems) &&
            strategy.consumedItems.length > 0
        ) {
            const leaves = strategy.consumedItems.map((item) => ({
                level: item.level,
                quantity: item.quantity,
                itemHrid: item.itemHrid,
                primary: Boolean(item.primary),
                protectFrom: effectiveProtectFrom(item.protectFrom, item.level),
                attempts: item.attempts || 0,
                protections: item.protections || 0,
            }));
            const protectionLine = bill.find((line) => line.kind === 'protection');
            const protectionsNeeded = leaves.reduce((sum, leaf) => sum + leaf.quantity * leaf.protections, 0);
            // Protections the plan spends but the bill has no line for would be left off the shopping list
            if (protectionsNeeded > EPS && (!protectionLine || protectionLine.itemHrid === MIRROR_HRID)) return null;
            return {
                route: 'mirror',
                itemHrid,
                targetLevel,
                protectFrom: effectiveProtectFrom(strategy.protectFrom, targetLevel),
                protectionItemHrid: protectionLine?.itemHrid || null,
                mirrorCount: strategy.mirrorCount || 0,
                copyItemHrid: strategy.copyItemHrid || null,
                leaves,
                bill,
                unitPrices,
                mirrorSkipped: false,
            };
        }

        const protectFrom = effectiveProtectFrom(strategy.protectFrom, targetLevel);
        const mirrorSkipped = Boolean(strategy.usedMirror);
        if (protectFrom === 0) {
            return {
                route: 'single',
                itemHrid,
                targetLevel,
                protectFrom: 0,
                protectionItemHrid: null,
                unitPrices,
                mirrorSkipped,
            };
        }
        // A mirror plan carries no protection item of its own; neither does a strategy that priced none
        let protectionItemHrid =
            strategy.protectionItemHrid || bill.find((line) => line.kind === 'protection')?.itemHrid;
        if (!protectionItemHrid) {
            const cheapest = getCheapestProtectionPrice(itemHrid, { context: 'profit' });
            protectionItemHrid = cheapest?.itemHrid;
            if (protectionItemHrid && !unitPrices[protectionItemHrid]) {
                unitPrices[protectionItemHrid] = {
                    unitPrice: cheapest.price || 0,
                    ...(cheapest.partial ? { partial: true } : {}),
                };
            }
        } else if (!unitPrices[protectionItemHrid]) {
            unitPrices[protectionItemHrid] = {
                unitPrice: strategy.protectionAskPrice || 0,
                ...(partials.protection ? { partial: true } : {}),
            };
        }
        // Protecting with nothing to protect with would plan attempts the bill cannot buy for
        if (!protectionItemHrid || protectionItemHrid === MIRROR_HRID) return null;
        return {
            route: 'single',
            itemHrid,
            targetLevel,
            protectFrom,
            protectionItemHrid,
            unitPrices,
            mirrorSkipped,
        };
    } catch (error) {
        console.error('[Best Protection Plan] Could not work out the plan:', error);
        return null;
    }
}

/**
 * What the player holds of an item at one enhancement level.
 * @param {string} itemHrid - Item
 * @param {number} level - Enhancement level
 * @param {string|Array<string>|null} [ownerId] - Reservation owners whose claims do not reduce what is available
 * @returns {{have: number, available: number}} Bag count (plus bought-but-unclaimed at +0) and what is left once
 *   other owners' claims are taken out
 */
export function heldCopies(itemHrid, level, ownerId = MISSING_MATS_OWNER) {
    const inventory = dataManager.getInventory() || [];
    let bag = 0;
    for (const row of inventory) {
        if (
            row.itemHrid === itemHrid &&
            (Number(row.enhancementLevel) || 0) === level &&
            (!row.itemLocationHrid || row.itemLocationHrid === INVENTORY_LOCATION)
        ) {
            bag += row.count || 0;
        }
    }
    const have = bag + (level === 0 ? unclaimedBoughtCount(itemHrid) : 0);
    const available = effectiveInventory(itemHrid, level, { excludeOwner: ownerId, held: have });
    return { have, available };
}

/** A holdings lookup: (itemHrid, level) => count or {have, available}; normalized to {have, available} */
function normalizeHoldings(holdings) {
    const lookup = holdings || ((hrid, level) => heldCopies(hrid, level));
    return (hrid, level) => {
        const value = lookup(hrid, level);
        if (value && typeof value === 'object') {
            const available = Math.max(0, Number(value.available ?? value.have) || 0);
            return { have: Math.max(0, Number(value.have ?? available) || 0), available };
        }
        const count = Math.max(0, Number(value) || 0);
        return { have: count, available: count };
    };
}

/**
 * The copies a mirror route builds, in the order it builds them, with what the player already holds.
 *
 * Order: lowest level first, the primary item before a plain copy at the same level. The mirrors join copies
 * upward from the bottom of the chain, so the lowest copy is the first one the route needs, and the cheapest
 * builds finish first. Held copies at a level are shared out in that order, and one pool serves the primary and
 * the copy lineage when they are the same item (an unrefined item).
 * @param {Object} plan - A `mirror` plan
 * @param {Function} [holdings] - (itemHrid, level) => count or {have, available}; the bag by default
 * @param {number} [copies=1] - Copies of the finished item wanted
 * @returns {Array<{level: number, itemHrid: string, primary: boolean, protectFrom: number, attempts: number,
 *   protections: number, quantity: number, needed: number, held: number, toBuild: number, toBuildWhole: number}>}
 *   `needed` and `toBuildWhole` are whole copies; `toBuild` is the expected (possibly fractional) amount the
 *   bill is scaled by
 */
export function mirrorRouteSteps(plan, holdings, copies = 1) {
    const lookup = normalizeHoldings(holdings);
    const n = Math.max(1, Math.floor(Number(copies)) || 1);
    const ordered = [...plan.leaves].sort((a, b) => a.level - b.level || Number(b.primary) - Number(a.primary));
    const pool = new Map();
    return ordered.map((leaf) => {
        const need = leaf.quantity * n;
        const needed = Math.ceil(need - EPS);
        let held = 0;
        // A +0 leaf is the bought base itself, covered by the +0 stock the bill counts
        if (leaf.level >= 1) {
            const key = `${leaf.itemHrid}|${leaf.level}`;
            if (!pool.has(key)) pool.set(key, lookup(leaf.itemHrid, leaf.level).available);
            held = Math.min(pool.get(key), needed);
            pool.set(key, pool.get(key) - held);
        }
        return {
            ...leaf,
            quantity: need,
            needed,
            held,
            toBuild: Math.max(0, need - held),
            toBuildWhole: Math.max(0, needed - held),
        };
    });
}

/**
 * Whose claims a plan's figures leave out: the asker's own, and a goal's for enhancing this same item (a mirror
 * route is only planned from a +0 copy).
 * @param {string|null} ownerId - The asker
 * @param {Object} plan - A resolved plan
 * @returns {string|Array<string>|null} For `excludeOwner`
 */
function askingFor(ownerId, plan) {
    const goalOwners = ownerId ? goalPlanner()?.enhanceClaimOwners?.(plan.itemHrid, 0) || [] : [];
    return goalOwners.length ? [ownerId, ...goalOwners] : ownerId;
}

/**
 * What a mirror route still has to buy, as material lines the Missing Mats tabs read.
 *
 * Starts from the strategy's own bill and takes out what held copies cover: a covered leaf drops its share of
 * the materials, its protection and its +0 copy. The mirrors are all still needed. Counts are rounded up in
 * total, and what the player holds of each item (all uses of it together) comes off last.
 * @param {Object} plan - A `mirror` plan
 * @param {{ownerId?: string|null, copies?: number, holdings?: Function}} [options] - `holdings` as in
 *   {@link mirrorRouteSteps}
 * @returns {Array<Object>} Lines with itemHrid, itemName, required, have, queued, available, missing,
 *   isTradeable, isUpgradeItem, plus unitPrice, partial and kind for pricing
 */
export function mirrorRouteRequirements(plan, { ownerId = MISSING_MATS_OWNER, copies = 1, holdings } = {}) {
    const asker = askingFor(ownerId, plan);
    const lookup = normalizeHoldings(holdings || ((hrid, level) => heldCopies(hrid, level, asker)));
    const n = Math.max(1, Math.floor(Number(copies)) || 1);
    const steps = mirrorRouteSteps(plan, lookup, n);

    const attemptsAll = plan.leaves.reduce((sum, leaf) => sum + leaf.quantity * n * leaf.attempts, 0);
    const attemptsLeft = steps.reduce((sum, step) => sum + step.toBuild * step.attempts, 0);
    const protectionsAll = plan.leaves.reduce((sum, leaf) => sum + leaf.quantity * n * leaf.protections, 0);
    const protectionsLeft = steps.reduce((sum, step) => sum + step.toBuild * step.protections, 0);
    const materialShare = attemptsAll > EPS ? attemptsLeft / attemptsAll : 0;
    const protectionShare = protectionsAll > EPS ? protectionsLeft / protectionsAll : 0;

    const needs = new Map();
    const add = (hrid, count, unitPrice, partial, kind, name) => {
        if (!hrid || !(count > EPS)) return;
        const entry = needs.get(hrid) || { count: 0, unitPrice: unitPrice || 0, partial: false, kind, name };
        entry.count += count;
        if (!(entry.unitPrice > 0) && unitPrice > 0) entry.unitPrice = unitPrice;
        if (partial) entry.partial = true;
        needs.set(hrid, entry);
    };

    for (const line of plan.bill) {
        if (line.kind === 'material')
            add(line.itemHrid, line.count * n * materialShare, line.unitPrice, line.partial, 'material', line.name);
        else if (line.kind === 'protection')
            add(line.itemHrid, line.count * n * protectionShare, line.unitPrice, line.partial, 'protection', line.name);
        else if (line.kind === 'mirror')
            add(line.itemHrid, line.count * n, line.unitPrice, line.partial, 'mirror', line.name);
    }
    // Every copy still to build starts from a +0 of its own lineage
    const baseLines = plan.bill.filter((line) => line.kind === 'base');
    for (const step of steps) {
        const baseLine = baseLines.find((line) => line.itemHrid === step.itemHrid);
        add(step.itemHrid, step.toBuild, baseLine?.unitPrice || 0, baseLine?.partial, 'base', baseLine?.name);
    }

    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
    const lines = [];
    for (const [hrid, entry] of needs) {
        const required = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(entry.count - EPS));
        if (!(required > 0)) continue;
        const { have, available } = lookup(hrid, 0);
        lines.push({
            itemHrid: hrid,
            itemName: entry.name || itemDetailMap[hrid]?.name || nameOf(hrid),
            required,
            have,
            queued: 0,
            available,
            missing: Math.max(0, required - available),
            isTradeable: itemDetailMap[hrid]?.isTradable === true,
            isUpgradeItem: false,
            unitPrice: entry.unitPrice,
            partial: entry.partial,
            kind: entry.kind,
        });
    }
    return lines;
}

/**
 * The bill a Missing Mats press buys for: the plan's own route when it is a mirror route, the ordinary
 * enhancement bill otherwise. One door for the button, its tabs and its live updates, and the summary box.
 * @param {Object|null} plan - Resolved plan, or null for the player's own protection choice
 * @param {{itemHrid: string, startLevel: number, targetLevel: number, protectionItemHrid: string|null,
 *   protectFrom: number, repeatCount: number|null, ownerId?: string|null, copies?: number,
 *   holdings?: Function}} context - What the panel asks for
 * @returns {Array<Object>} Material lines
 */
export function planRequirementLines(plan, context) {
    if (plan?.route === 'mirror') {
        return mirrorRouteRequirements(plan, {
            ownerId: context.ownerId ?? MISSING_MATS_OWNER,
            copies: context.copies,
            holdings: context.holdings,
        });
    }
    return calculateEnhancementMaterialRequirements(
        context.itemHrid,
        context.startLevel,
        context.targetLevel,
        context.protectionItemHrid,
        context.protectFrom,
        context.repeatCount,
        context.ownerId ?? MISSING_MATS_OWNER,
        context.copies ?? 1
    );
}

/**
 * The next thing to do on a mirror route: the first copy not covered by held ones, else the mirror combines.
 * @param {Object} plan - A `mirror` plan
 * @param {Function} [holdings] - As in {@link mirrorRouteSteps}
 * @param {number} [copies=1] - Copies of the finished item wanted
 * @returns {{kind: 'build', level: number, itemHrid: string, primary: boolean, protectFrom: number,
 *   attempts: number|null}|{kind: 'combine', mirrors: number}} What to do next; `attempts` is the whole
 *   expected attempts to build that one copy from +0
 */
export function planNextStep(plan, holdings, copies = 1) {
    const steps = mirrorRouteSteps(plan, holdings, copies);
    const next = steps.find((step) => step.level >= 1 && step.toBuildWhole > 0);
    if (next) {
        return {
            kind: 'build',
            level: next.level,
            itemHrid: next.itemHrid,
            primary: next.primary,
            protectFrom: next.protectFrom,
            attempts: calculateEnhancementWholeAttempts(next.itemHrid, 0, next.level, next.protectFrom),
        };
    }
    const n = Math.max(1, Math.floor(Number(copies)) || 1);
    return { kind: 'combine', mirrors: Math.ceil(plan.mirrorCount * n - EPS) };
}

function formatCount(count) {
    return count >= 10000 ? formatKMB(count, 1) : Math.round(count).toLocaleString('en-US');
}

function protectionNote(plan, step) {
    if (!step.protectFrom) return 'no protection';
    return `prot from +${step.protectFrom}, ${nameOf(plan.protectionItemHrid)}`;
}

/**
 * The steps of a mirror route as one phrase. Steps of the same item, level and Protect From merge (a primary and a
 * plain copy of the same item are one step to the player); copies of a different item than the primary (a refined
 * piece's unrefined base) stay apart and are named. A Protect From and protection item every step shares is said once.
 * @param {Object} plan - A `mirror` plan
 * @param {Array<Object>} steps - From {@link mirrorRouteSteps}
 * @returns {string} e.g. "13× +12 and 21× +13 copies (prot from +7, Regal Jewel)"
 */
function routeStepsText(plan, steps) {
    const groups = [];
    for (const step of steps) {
        const found = groups.find(
            (g) => g.itemHrid === step.itemHrid && g.level === step.level && g.protectFrom === step.protectFrom
        );
        if (found) {
            found.needed += step.needed;
            found.held += step.held;
        } else {
            groups.push({
                itemHrid: step.itemHrid,
                level: step.level,
                protectFrom: step.protectFrom,
                needed: step.needed,
                held: step.held,
            });
        }
    }
    const built = groups.filter((g) => g.level > 0);
    const named = new Set(groups.map((g) => g.itemHrid)).size > 1;
    const shared = built.length > 0 && built.every((g) => g.protectFrom === built[0].protectFrom);
    const totalBuilt = built.reduce((sum, g) => sum + g.needed, 0);
    const part = (g, last) => {
        const count = `${formatCount(g.needed)}× +${g.level}`;
        if (g.level === 0) return named ? `${count} ${nameOf(g.itemHrid)}` : count;
        const held = g.held > 0 ? `${formatCount(g.held)} held` : '';
        const who = named ? ` ${nameOf(g.itemHrid)}` : '';
        // The noun follows the count; a shared note puts it after the last step only
        const noun = named
            ? ''
            : shared
              ? last
                  ? totalBuilt === 1
                      ? ' copy'
                      : ' copies'
                  : ''
              : ` ${g.needed === 1 ? 'copy' : 'copies'}`;
        const note = shared ? held : [held, protectionNote(plan, g)].filter(Boolean).join('; ');
        return `${count}${who}${noun}${note ? ` (${note})` : ''}`;
    };
    const parts = groups.map((g, index) => part(g, index === groups.length - 1));
    const joined = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
    return shared ? `${joined} (${protectionNote(plan, built[0])})` : joined;
}

function mirrorsText(count) {
    return `${formatCount(count)} ${count === 1 ? "Philosopher's Mirror" : "Philosopher's Mirrors"}`;
}

/**
 * Structured summary of a plan for the UI: the route, its steps, what it still buys and the price of that.
 *
 * Unpriced is never 0: a line with no price adds nothing to the figure but sets `total.unpriced`, and a priced
 * line whose price is itself a lower bound sets `total.estimated`; either makes the figure a floor
 * (`total.lowerBound`).
 * @param {Object} plan - A resolved plan (either route)
 * @param {Function} [holdings] - (itemHrid, level) => count or {have, available}; the bag by default
 * @param {{requirements?: Array<Object>, copies?: number, ownerId?: string|null}} [options] -
 *   `requirements` are the lines Missing Mats will buy for (required for a single-route plan, whose bill
 *   depends on the panel's attempts); a mirror route works them out itself
 * @returns {{route: string, itemHrid: string, targetLevel: number, protectFrom: number,
 *   protectionItemHrid: string|null, mirrorSkipped: boolean, steps: Array<Object>, mirrorsNeeded: number,
 *   buys: Array<{itemHrid: string, name: string, kind: string, count: number, unitPrice: number,
 *   totalCost: number, unpriced: boolean, partial: boolean}>|null,
 *   total: {coins: number, unpriced: boolean, estimated: boolean, lowerBound: boolean}|null,
 *   next: Object|null, text: string, lines: string[]}} `buys` and `total` are null when the lines are unknown
 */
export function summarizeBestProtectionPlan(plan, holdings, { requirements = null, copies = 1, ownerId } = {}) {
    const asker = askingFor(ownerId ?? MISSING_MATS_OWNER, plan);
    const lookup = normalizeHoldings(holdings || ((hrid, level) => heldCopies(hrid, level, asker)));
    const isMirror = plan.route === 'mirror';
    const steps = isMirror ? mirrorRouteSteps(plan, lookup, copies) : [];
    const lines =
        requirements || (isMirror ? mirrorRouteRequirements(plan, { ownerId, copies, holdings: lookup }) : null);

    let buys = null;
    let total = null;
    if (lines) {
        buys = lines
            .filter((line) => line && line.isTradeable !== false && line.missing > 0 && line.itemHrid !== '/items/coin')
            .map((line) => {
                const price = line.unitPrice !== undefined ? line : plan.unitPrices?.[line.itemHrid];
                const unitPrice = price?.unitPrice || 0;
                const unpriced = !(unitPrice > 0);
                return {
                    itemHrid: line.itemHrid,
                    name: line.itemName || nameOf(line.itemHrid),
                    kind: line.kind || 'material',
                    count: line.missing,
                    unitPrice,
                    totalCost: unpriced ? 0 : unitPrice * line.missing,
                    unpriced,
                    partial: Boolean(price?.partial),
                };
            });
        const unpriced = buys.some((buy) => buy.unpriced);
        const estimated = buys.some((buy) => buy.partial);
        total = {
            coins: buys.reduce((sum, buy) => sum + buy.totalCost, 0),
            unpriced,
            estimated,
            lowerBound: unpriced || estimated,
        };
    }

    const mirrorsNeeded = isMirror
        ? Math.ceil(plan.mirrorCount * Math.max(1, Math.floor(Number(copies)) || 1) - EPS)
        : 0;
    const next = isMirror ? planNextStep(plan, lookup, copies) : null;

    const buysText = buys
        ? buys.length === 0
            ? 'nothing missing'
            : buys.map((buy) => `${formatCount(buy.count)} ${buy.name}`).join(', ')
        : null;
    // Nothing priced: a "≥ 0" floor would read as a figure, so say there is no price (as the button's label does)
    const nothingPriced = Boolean(buys && buys.length > 0 && buys.every((buy) => buy.unpriced));
    const totalText =
        total && buys.length > 0
            ? nothingPriced
                ? 'no price ⚠'
                : `${total.lowerBound ? '≥' : '≈'} ${formatKMB(total.coins, 1)}${total.lowerBound ? ' ⚠' : ''}`
            : '';

    const outLines = [];
    let text;
    if (isMirror) {
        const stepText = routeStepsText(plan, steps);
        outLines.push(`Mirror route: build ${stepText}, then ${mirrorsText(mirrorsNeeded)} to +${plan.targetLevel}`);
        if (buys)
            outLines.push(
                `Buys: ${buys.length ? buys.map((b) => `${formatCount(b.count)} ${b.name}`).join(' · ') : 'nothing missing'}${totalText ? `   ${totalText}` : ''}`
            );
        outLines.push(
            next.kind === 'build'
                ? `Next: build a +${next.level} copy (E fills ${next.attempts ?? '?'} attempts)`
                : `Next: combine with ${mirrorsText(next.mirrors)} (E fills ${formatCount(next.mirrors)})`
        );
        text = `Plan: ${stepText} → ${mirrorsNeeded} mirrors${buys ? ` · buys ${buysText}` : ''}${totalText ? ` · ${totalText}` : ''}`;
    } else {
        const how =
            plan.protectFrom === 0
                ? 'no protection'
                : `protect from +${plan.protectFrom} with ${nameOf(plan.protectionItemHrid)}`;
        const tail = buys ? ` · buys ${buysText}${totalText ? ` ${totalText}` : ''}` : '';
        outLines.push(`Best plan: ${how}${tail}`);
        text = `Plan: ${how}${tail}`;
    }

    return {
        route: plan.route,
        itemHrid: plan.itemHrid,
        targetLevel: plan.targetLevel,
        protectFrom: plan.protectFrom,
        protectionItemHrid: plan.protectionItemHrid,
        mirrorSkipped: Boolean(plan.mirrorSkipped),
        steps: steps.map((step) => ({
            level: step.level,
            itemHrid: step.itemHrid,
            primary: step.primary,
            needed: step.needed,
            held: step.held,
            toBuild: step.toBuildWhole,
            protectFrom: step.protectFrom,
            protectionItemHrid: step.protectFrom ? plan.protectionItemHrid : null,
        })),
        mirrorsNeeded,
        buys,
        total,
        next,
        text,
        lines: outLines,
    };
}

/**
 * The compare line for a player who set their own protection: what it costs against the best plan.
 * Both figures are the expected total cost to reach the target from the current level, from one cost model
 * (`compareProtectionCosts`). Nothing is returned (no line) when the setting is off, the slot holds a
 * Philosopher's Mirror, Protect From is below 2, the best plan is the player's own, or the player's plan costs
 * the same or less. A figure with an unpriced or estimated input is a floor, and a saving is never claimed
 * from a floor: the line then says the prices are missing.
 * @param {string} itemHrid - Item being enhanced
 * @param {number} targetLevel - Target level
 * @param {{startLevel?: number, protectionItemHrid: string|null, protectFrom: number}} own - The player's choice
 * @returns {{kind: 'compare', own: Object, best: Object, saves: number|null, text: string, lines: string[]}|null}
 *   The line, or null when there is nothing to say
 */
export function compareOwnProtection(itemHrid, targetLevel, { startLevel = 0, protectionItemHrid, protectFrom }) {
    if (!config.getSetting(PLAN_BEST_PROTECTION_SETTING)) return null;
    if (!protectionItemHrid || protectionItemHrid === MIRROR_HRID || !(protectFrom >= 2)) return null;
    try {
        const compared = compareProtectionCosts(
            itemHrid,
            targetLevel,
            getEnhancingParams(),
            { startLevel, protectFrom, protectionItemHrid },
            { priceContext: 'profit' }
        );
        if (!compared) return null;
        const { own, best } = compared;
        const effective = effectiveProtectFrom(protectFrom, targetLevel);
        if (
            best.kind === 'single' &&
            best.protectFrom === effective &&
            (effective === 0 || best.protectionItemHrid === protectionItemHrid)
        ) {
            return null;
        }
        const ownPartial = own.unpriced || own.estimated || !(own.cost > 0);
        const bestPartial = best.unpriced || best.estimated || !(best.cost > 0);
        let saves = null;
        if (!ownPartial && !bestPartial) {
            // The same or cheaper than the best: nothing to say, and never a "saves 0"
            if (own.cost - best.cost <= best.cost * 1e-6) return null;
            saves = own.cost - best.cost;
        }
        const figure = (cost, partial) => (partial ? `≥ ${formatKMB(cost || 0, 2)} ⚠` : `≈ ${formatKMB(cost, 2)}`);
        const route = (kind, from, hrid) => {
            if (kind === 'mirror') return 'mirror route';
            return from > 0 ? `prot from +${from} with ${nameOf(hrid)}` : 'no protection';
        };
        const ownLabel = route('single', effective, protectionItemHrid);
        const ownText = own.cost > 0 ? figure(own.cost, ownPartial) : '(prices missing)';
        const bestLabel = route(best.kind, best.protectFrom, best.protectionItemHrid);
        const bestText =
            saves !== null ? `${figure(best.cost, false)} (saves ${figure(saves, false)})` : '(prices missing)';
        const text = `Your plan: ${ownLabel} ${ownText} · Best: ${bestLabel} ${bestText}`;
        return { kind: 'compare', own, best, saves, text, lines: [text] };
    } catch (error) {
        console.error('[Best Protection Plan] Could not compare the plans:', error);
        return null;
    }
}

/**
 * Hover text saying which plan a figure assumed.
 * @param {Object} plan - The plan
 * @param {boolean} slotEmpty - True when the slot is empty, false when only Protect From is 0
 * @param {{text?: string}|null} [summary] - Its summary, for a mirror route's steps
 * @returns {string} One or two sentences
 */
export function describeBestProtectionPlan(plan, slotEmpty, summary = null) {
    const why = slotEmpty ? 'the slot is empty' : 'Protect From is 0';
    if (plan.route === 'mirror') {
        return `Assumes the best plan (${why}), a Philosopher's Mirror route. ${summary?.text || ''}`.trim();
    }
    let text;
    if (plan.protectFrom === 0) {
        text = `Assumes no protection (best plan; ${why}).`;
    } else {
        text = `Assumes protection from +${plan.protectFrom} with ${nameOf(plan.protectionItemHrid)} (best plan; ${why}).`;
    }
    if (plan.mirrorSkipped) {
        text +=
            " The best overall plan uses Philosopher's Mirrors; this item is above +0, so this is the best route without them.";
    }
    return text;
}
