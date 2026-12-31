/**
 * Material Calculator Utility
 * Shared calculation logic for material requirements with artisan bonus
 */

import dataManager from '../core/data-manager.js';
import { parseArtisanBonus, getDrinkConcentration } from './tea-parser.js';
import { getEnhancingParams } from './enhancement-config.js';
import { calculateEnhancement, protectionKeepChance } from './enhancement-calculator.js';
import { resolveActionContext, resolveLoadoutContext, loadoutDrinks } from './action-context.js';
import { runningAction } from './combat-actions.js';
import { parseItemHash, upgradeStackLevel } from './item-hash.js';
import { mirrorRunSteps } from './mirror-route.js';
import { effectiveInventory, INVENTORY_LOCATION, reservedElsewhere, shortfallNote } from './inventory-reservations.js';
import {
    artisanInputTotal as calculateTotalRequired,
    getArtisanMaterialMode,
    usesWorstCaseRounding,
} from './artisan-material-mode.js';
import { artisanBonusFor } from './artisan-bonus.js';
import { expandCrafts } from './acquisition-route.js';

export { ARTISAN_MATERIAL_MODE } from './artisan-material-mode.js';

/**
 * Unenhanced units of an item sitting in the bag.
 *
 * `getInventory()` mixes bag, equipped and listed rows, told apart only by
 * `itemLocationHrid`, and a craft spends none but the bag's. A row with no
 * location at all is kept, as every caller predating location mattering expects.
 *
 * @param {Array<Object>} inventory - Rows from `getInventory()`
 * @param {string} itemHrid - Item
 * @param {number} [level=0] - Enhancement level of the stack to count (an upgrade slot can
 *   point at an enhanced copy)
 * @returns {number} Units held
 */
function heldInBag(inventory, itemHrid, level = 0) {
    return inventory
        .filter(
            (i) =>
                i.itemHrid === itemHrid &&
                (Number(i.enhancementLevel) || 0) === level &&
                (!i.itemLocationHrid || i.itemLocationHrid === INVENTORY_LOCATION)
        )
        .reduce((sum, i) => sum + (i.count || 0), 0);
}

/**
 * How many actions a held stack affords at a possibly fractional per-action cost.
 *
 * A plain `Math.floor(available / perAction)` trips over IEEE division when the
 * artisan reduction makes the per-action cost fractional: `8880 / 8.88` evaluates
 * to `999.9999999999999`, and the panel says 999 crafts when the bag holds
 * exactly 1000 actions' worth. The nudge is thousands of ULPs — far larger than
 * any accumulated division error — while claiming a spurious extra action would
 * need the stack to be within one trillionth of a whole action, which integer
 * inventories cannot produce.
 *
 * @param {number} available - Units held
 * @param {number} perAction - Units consumed per action (may be fractional)
 * @returns {number} Whole actions affordable; Infinity when the action consumes none
 */
export function affordableActions(available, perAction) {
    if (!(perAction > 0)) return Infinity;
    const ratio = available / perAction;
    return Math.floor(ratio + ratio * 1e-12 + 1e-12);
}

/** Per {@link QueuedMaterials}: stock key to the units each queued action uses */
const usesByAction = new WeakMap();

/**
 * What the action queue will use, as a map of stock key to units, that also remembers which action uses them: the
 * reservation ledger needs that to tell a plan's own queued step from anyone else's.
 */
class QueuedMaterials extends Map {
    /**
     * @param {string} key - `itemHrid`, or `itemHrid@level` above +0
     * @param {number} count - Units the action will use
     * @param {string} actionHrid - The queued action
     */
    add(key, count, actionHrid) {
        this.set(key, (this.get(key) || 0) + count);
        if (!usesByAction.has(this)) usesByAction.set(this, {});
        const uses = (usesByAction.get(this)[key] ??= {});
        uses[actionHrid] = (uses[actionHrid] || 0) + count;
    }

    /**
     * @param {string} key - Stock key
     * @returns {Object<string, number>} Queued craft to the units of this stock it will use; alchemy and enhancing
     *   are left out, since their action does not say which item it is for
     */
    byAction(key) {
        return usesByAction.get(this)?.[key] || {};
    }

    /**
     * The tally without what a list's own crafts will use: a player who has bought the base's materials and queued
     * its craft is following the list, and counting them as spoken for would ask for a second set.
     * @param {Map<string, Object<string, number>>} own - Units of a stock each of the list's crafts still uses
     * @returns {QueuedMaterials} A copy
     */
    without(own) {
        const left = new QueuedMaterials();
        for (const [key, total] of this) {
            let rest = total;
            for (const [action, units] of Object.entries(this.byAction(key))) {
                const mine = Math.min(units, own.get(key)?.[action] || 0);
                rest -= mine;
                if (units > mine) left.add(key, units - mine, action);
            }
            left.set(key, rest);
        }
        return left;
    }
}

/**
 * Calculate materials reserved by queued actions
 * @param {string} actionHrid - Action HRID to check queue for (optional - if null, calculates for ALL queued actions)
 * @param {Object} [options]
 * @param {string} [options.artisanMode] - Rounding to bill queued crafts with; the player's setting when left out
 * @param {(row: Object, left: number) => number} [options.craftsOf] - How many of a craft row's remaining actions will
 *   really run; all of them when left out
 * @returns {QueuedMaterials} Map of itemHrid -> queued quantity (an upgrade item queued at an
 *   enhancement level above 0 is keyed `itemHrid@level`); `byAction(key)` splits one by queued action
 */
export function calculateQueuedMaterialsForAction(actionHrid = null, { artisanMode, craftsOf } = {}) {
    const queuedMaterials = new QueuedMaterials();
    const gameData = dataManager.getInitClientData();

    if (!gameData) {
        return queuedMaterials;
    }

    // Get all queued actions
    const queuedActions = dataManager.getCurrentActions();

    if (!queuedActions || queuedActions.length === 0) {
        return queuedMaterials;
    }

    const mode = artisanMode ?? getArtisanMaterialMode();
    // Which entry runs now: it reads the gear and drinks worn now, every other entry the loadout it was queued under
    const running = runningAction(queuedActions);

    // Process each queued action
    for (const queuedAction of queuedActions) {
        // If actionHrid is specified, only process matching actions
        if (actionHrid && queuedAction.actionHrid !== actionHrid) {
            continue;
        }

        const actionDetails = dataManager.getActionDetails(queuedAction.actionHrid);
        if (!actionDetails) {
            // Alchemy and enhancing name what they spend by hash and by the item, not by the action's details
            const left = queuedAction.hasMaxCount ? queuedAction.maxCount - queuedAction.currentCount : 0;
            if (left > 0) addQueuedHashConsumption(queuedMaterials, queuedAction, null, left);
            continue;
        }

        // Calculate remaining actions for this queued action
        // Finite actions: maxCount is target, currentCount is progress
        // Infinite actions: Skip for now (would require material limit calculation which is complex)
        let actionCount = 0;
        if (queuedAction.hasMaxCount) {
            actionCount = queuedAction.maxCount - queuedAction.currentCount;
        } else {
            // Infinite action - skip for now (materials for infinite actions are complex)
            // User can use the "Ignore queue" setting if they queue many infinite actions
            continue;
        }

        if (craftsOf) actionCount = craftsOf(queuedAction, actionCount);
        if (actionCount <= 0) {
            continue;
        }

        // Artisan from the drinks this entry will run with: the loadout it was queued under (as the queue's time
        // walk costs it), not the per-skill pick for a fresh action. An entry with no loadout id keeps that pick.
        const context =
            typeof queuedAction.characterLoadoutID === 'number'
                ? resolveLoadoutContext(actionDetails.type, queuedAction.characterLoadoutID, {
                      running: queuedAction === running,
                  })
                : null;
        const artisanBonus = calculateArtisanBonus(actionDetails, {
            worstCase: usesWorstCaseRounding(mode, actionCount),
            context,
        });

        // Process regular input items
        if (actionDetails.inputItems && actionDetails.inputItems.length > 0) {
            for (const input of actionDetails.inputItems) {
                const basePerAction = input.count || input.amount || 1;

                // Calculate total materials needed for this queued action
                const totalForAction = calculateTotalRequired(basePerAction, artisanBonus, actionCount, mode);

                // Add to queued total
                queuedMaterials.add(input.itemHrid, totalForAction, queuedAction.actionHrid);
            }
        }

        // Process upgrade item (if exists)
        if (actionDetails.upgradeItemHrid) {
            // Upgrade items always need exactly 1 per action, no artisan reduction. A craft that
            // consumes an enhanced copy (its primaryItemHash names the stack) spends that level's
            // stock, not the +0 one, so it is tallied under `hrid@level`
            const totalForAction = actionCount;
            const { itemHrid: stackHrid, level: stackLevel } = parseItemHash(queuedAction.primaryItemHash);
            const level = stackHrid === actionDetails.upgradeItemHrid && stackLevel > 0 ? stackLevel : 0;
            const key = level > 0 ? `${actionDetails.upgradeItemHrid}@${level}` : actionDetails.upgradeItemHrid;

            queuedMaterials.add(key, totalForAction, queuedAction.actionHrid);
        }

        addQueuedHashConsumption(queuedMaterials, queuedAction, actionDetails, actionCount);
    }

    return queuedMaterials;
}

/**
 * Inputs (keyed like the queue tally: `hrid`, or `hrid@level` for an enhanced upgrade input) of every queued
 * unlimited row. The shared queue tally skips an unlimited row because its need has no end, so a bulk sell
 * holds the whole stack of each of its inputs instead: it will keep consuming whatever is there.
 * @param {{upgradeStackOnly?: boolean}} [options] - A craft that upgrades an enhanced copy also claims the +0
 *   upgrade item here, the careful side for a sale; `upgradeStackOnly` leaves it out and names the copy alone
 * @returns {Set<string>}
 */
export function unlimitedRowInputs({ upgradeStackOnly = false } = {}) {
    const keys = new Set();
    try {
        for (const action of dataManager.getCurrentActions?.() || []) {
            if (!action || action.isDone || action.hasMaxCount) continue;
            const details = dataManager.getActionDetails?.(action.actionHrid);
            for (const input of details?.inputItems || []) if (input?.itemHrid) keys.add(input.itemHrid);
            const upgrade = details?.upgradeItemHrid;
            if (upgrade && !(upgradeStackOnly && upgradeStackLevel(upgrade, action) > 0)) keys.add(upgrade);
            // Alchemy and enhancing name what they spend by stack hash, not in inputItems: the item (at its
            // level), the catalyst or protection, and for enhancing the item's own enhancementCosts
            for (const hash of [action.primaryItemHash, action.secondaryItemHash]) {
                const { itemHrid, level } = parseItemHash(hash);
                if (itemHrid) keys.add(level > 0 ? `${itemHrid}@${level}` : itemHrid);
            }
            const enhancing =
                details?.type === '/action_types/enhancing' ||
                String(action.actionHrid).startsWith('/actions/enhancing/');
            if (enhancing) {
                const { itemHrid } = parseItemHash(action.primaryItemHash);
                const costs = itemHrid ? dataManager.getItemDetails?.(itemHrid)?.enhancementCosts : null;
                for (const cost of Array.isArray(costs) ? costs : []) if (cost?.itemHrid) keys.add(cost.itemHrid);
            }
        }
    } catch (error) {
        console.error('[Material Calculator] Reading unlimited queue rows failed:', error);
    }
    return keys;
}

/**
 * Add what a queued alchemy or enhancing action spends, which it names by stack hash (and, for
 * enhancing, in the item's own `enhancementCosts`) rather than in `inputItems`. A craft's bill must
 * not promise stock one of these will take first.
 *
 * Counts are upper bounds, the side that can only understate what is free: a catalyst is spent only on
 * a success and a protection item only on a failure, but a queued entry's odds are not known here, so
 * each remaining action counts as one of each. Enhancing materials are per attempt, and an item that
 * reaches its target early spends fewer.
 *
 * Keys follow the rest of the map: the +0 item by its hrid, an enhanced copy as `itemHrid@level`.
 * @param {QueuedMaterials} queuedMaterials - The map being built
 * @param {Object} queuedAction - A queued action (carries the item hashes)
 * @param {Object|null} actionDetails - Its game action details, when known
 * @param {number} actionCount - Remaining actions, above 0
 */
function addQueuedHashConsumption(queuedMaterials, queuedAction, actionDetails, actionCount) {
    const add = (key, count) => {
        // Not tied to the action: every enhance is one action hrid (and each alchemy tab another) whatever the item,
        // so a claim made for one item must not be read as covered by another item's
        if (key && count > 0) queuedMaterials.set(key, (queuedMaterials.get(key) || 0) + count);
    };
    const keyOf = (hash) => {
        if (!hash) return null;
        const { itemHrid, level } = parseItemHash(hash);
        if (!itemHrid) return null;
        return level > 0 ? `${itemHrid}@${level}` : itemHrid;
    };

    if (String(queuedAction.actionHrid).startsWith('/actions/alchemy/')) {
        const primary = parseItemHash(queuedAction.primaryItemHash);
        const bulk = Number(dataManager.getItemDetails?.(primary.itemHrid)?.alchemyDetail?.bulkMultiplier);
        add(keyOf(queuedAction.primaryItemHash), actionCount * (Number.isFinite(bulk) && bulk >= 1 ? bulk : 1));
        add(keyOf(queuedAction.secondaryItemHash), actionCount);
        return;
    }

    if (
        actionDetails?.type === '/action_types/enhancing' ||
        String(queuedAction.actionHrid).startsWith('/actions/enhancing/')
    ) {
        const primary = parseItemHash(queuedAction.primaryItemHash);
        if (!primary.itemHrid) return;
        // The item being enhanced leaves its level, once however many attempts it takes
        add(keyOf(queuedAction.primaryItemHash), 1);
        const costs = dataManager.getItemDetails?.(primary.itemHrid)?.enhancementCosts;
        if (Array.isArray(costs)) {
            for (const cost of costs) add(cost?.itemHrid, (Number(cost?.count) || 0) * actionCount);
        }
        add(keyOf(queuedAction.secondaryItemHash), actionCount);
    }
}

/**
 * Calculate material requirements for an action
 * @param {string} actionHrid - Action HRID (e.g., "/actions/crafting/celestial_enhancer")
 * @param {number} numActions - Number of actions to perform
 * @param {boolean} accountForQueue - Whether to subtract queued materials from available inventory (default: false)
 * @param {Object} [options] - Options
 * @param {string|null} [options.ownerId] - Who is asking, for the reservation ledger. Omitted
 *   is how every caller that predates the ledger calls this, and it must go on meaning
 *   "the ledger is not part of this figure" — so no claim is deducted without one, and
 *   none is deducted with one either while the ledger is switched off
 * @param {Object|null} [options.upgradeBaseAcquisition] - Explicit owned/bought preparation route.
 *   Its source level is counted separately from the final recipe level; enhancement inputs are added.
 *   With `baseCrafts` (item to the action that makes it) the base is crafted, not bought: the lines hold what its
 *   plan buys for every base not in the bag, and the base's own line is `crafted`, never a purchase.
 *   `inputCrafts` is the same for the recipe's other materials, whatever the base; a recipe without one has it on a
 *   descriptor of kind `none`.
 * @param {Map<string, number>|null} [options.claimed] - Units other lists opened beside this one take first, by
 *   `itemHrid`, or `itemHrid@level` above +0
 * @param {number|null} [options.upgradeItemLevel=0] - Enhancement level of the stack the panel's
 *   upgrade slot shows; 0 (the default) is the +0 stack, `null` an empty slot (nothing held)
 * @returns {Array<Object>} Array of material requirement objects (includes upgrade items)
 */
/**
 * Items a buy order has already bought for `itemHrid`, still sitting unclaimed
 * on the listing rather than in the inventory. Counting them keeps every
 * "Missing" figure falling while an order fills instead of only after the
 * claim; a claim moves them to the inventory and drops this by the same
 * amount, so nothing is counted twice.
 *
 * @param {string} itemHrid - Item
 * @returns {number} Unclaimed bought units across the character's buy listings
 */
export function unclaimedBoughtCount(itemHrid) {
    const listings = dataManager.getMarketListings?.() || [];
    return listings
        .filter((l) => l && !l.isSell && l.itemHrid === itemHrid && !(l.enhancementLevel > 0))
        .reduce((sum, l) => sum + (l.unclaimedItemCount || 0), 0);
}

/**
 * The two fields a material line carries only when another plan's claim is what
 * put it short.
 *
 * Carried conditionally, so a line computed without a reservation ledger is the
 * object it has always been — which is what lets every existing consumer, and
 * every existing snapshot of one, go on unchanged.
 *
 * @param {number} missing - The shortfall as computed
 * @param {string} itemHrid - The material
 * @param {number} required - Units the action needs in total
 * @param {number} have - Units held (including bought-but-unclaimed)
 * @param {number} queued - Units the action queue has spoken for
 * @param {number} reserved - Units other owners have claimed, beyond what `queued` already takes for them
 * @param {{excludeOwner: string|null, forAction: string|null, queuedBy?: Object<string, number>}} asker - Who is asking, as the ledger's readers take it
 * @param {number} [claimed=0] - Units an earlier line of this call already took from the same stock
 * @param {number} [level=0] - Enhancement level of the stock the line draws (a levelled upgrade slot)
 * @returns {{reserved?: number, reservedNote?: string}} Fields to spread onto the line
 */
function reservationFields(missing, itemHrid, required, have, queued, reserved, asker, claimed = 0, level = 0) {
    if (!(reserved > 0) || !(missing > 0)) return {};
    // Only when the claim is what made it short: a player who is simply out of
    // logs needs no explanation, and a note that fires either way explains
    // nothing. That is exactly "the bag, less the queue and less what an
    // earlier line for the same item already spoken for, covers the whole
    // requirement" — the same test the two sibling notes use. `missing +
    // reserved` is not that number and suppressed the commonest case of all: a
    // bag holding precisely what the action needs, every unit of it claimed.
    if (Math.max(0, have - queued - claimed) < required) return { reserved };
    // Named at the line's own level, the stock `reserved` was read from: a +3 slot's note is about +3 claims
    const reservedNote = shortfallNote(missing, itemHrid, level, asker);
    return reservedNote ? { reserved, reservedNote } : { reserved };
}

/**
 * One material line: required/have/queued/available/missing plus the optional
 * reservation fields, sharing stock with any earlier line this same call already
 * built for the identical item.
 *
 * A recipe whose upgrade item is also one of its regular inputs (every
 * advanced/expert/master/grandmaster charm: the upgrade slot takes the same item
 * the input list already lists 8 of) used to get two independent lines, each
 * checking the FULL held count against its own share — so 16 held read as
 * "enough" for both the 16-input line and the 2-upgrade line even though the
 * craft actually needs 18. `claimedByItem` is the running total an earlier line
 * for this item already spoken for in this call, so the second line sees only
 * what is left.
 *
 * @param {string} itemHrid - Material
 * @param {number} totalRequired - This line's own requirement (already rounded per the artisan mode)
 * @param {Object} params
 * @param {Array<Object>} params.inventory - From `dataManager.getInventory()`
 * @param {Map<string, number>} params.queuedMaterialsMap - itemHrid → queued units
 * @param {string|null} params.ownerId - Reservation ledger caller id
 * @param {string|Array<string>|null} [params.actionHrid] - The action (or actions) drawn for: a claim held for
 *   the same job is not deducted
 * @param {boolean} params.isUpgradeItem - Whether this line is the upgrade slot
 * @param {Map<string, number>} params.claimedByItem - Mutable running total per itemHrid, shared
 *   across every line built this call; updated in place so a later line for the same item sees
 *   what earlier lines already took
 * @returns {Object|null} A material line, or null when the item has no game data
 */
function buildMaterialLine(
    itemHrid,
    totalRequired,
    {
        inventory,
        queuedMaterialsMap,
        ownerId,
        actionHrid = null,
        isUpgradeItem,
        claimedByItem,
        upgradeItemLevel = 0,
        ownedBase = false,
        sourceLocation = null,
    }
) {
    const gameData = dataManager.getInitClientData();
    const itemDetails = gameData.itemDetailMap[itemHrid];
    if (!itemDetails) return null;

    // The upgrade line draws from the stack the panel's slot shows. `null` is an empty slot, which
    // affords nothing; a level above 0 is its own stock, so it keeps its own claim, own
    // queue figure (queue accounting counted +0 copies) and reads reservations at that level
    const slotEmpty = isUpgradeItem && upgradeItemLevel === null;
    const level = isUpgradeItem && upgradeItemLevel > 0 ? upgradeItemLevel : 0;
    const claimKey = level > 0 ? `${itemHrid}@${level}` : itemHrid;
    const ownedCount = ownedBase
        ? inventory
              .filter(
                  (item) =>
                      item.itemHrid === itemHrid &&
                      (item.enhancementLevel || 0) === level &&
                      item.itemLocationHrid !== '/item_locations/market_listing' &&
                      (!sourceLocation || (item.itemLocationHrid || INVENTORY_LOCATION) === sourceLocation) &&
                      item.count !== 0
              )
              .reduce((sum, item) => sum + (item.count ?? 1), 0)
        : 0;
    const have = slotEmpty
        ? 0
        : ownedBase
          ? ownedCount
          : (level > 0 ? 0 : unclaimedBoughtCount(itemHrid)) + heldInBag(inventory, itemHrid, level);
    const queued = slotEmpty ? 0 : queuedMaterialsMap.get(claimKey) || 0;
    // Units a queued step of a plan will use are in that plan's claim too: `queued` has taken them already
    const queuedBy = queued > 0 ? queuedMaterialsMap.byAction(claimKey) : null;
    const asker = { excludeOwner: ownerId, forAction: actionHrid, ...(queuedBy ? { queuedBy } : {}) };
    const reserved = ownerId ? reservedElsewhere(itemHrid, level, asker) : 0;
    const claimed = claimedByItem.get(claimKey) || 0;
    const available = Math.max(0, have - queued - reserved - claimed);
    const missingAmount = Math.max(0, totalRequired - available);

    claimedByItem.set(claimKey, claimed + totalRequired);

    return {
        itemHrid,
        itemName: itemDetails.name,
        required: totalRequired,
        have,
        queued,
        available,
        missing: missingAmount,
        isTradeable: itemDetails.isTradable === true, // British spelling
        isUpgradeItem,
        // Only a levelled line names its stack, so every +0 line keeps the shape it always had
        ...(level > 0 ? { enhancementLevel: level } : {}),
        ...reservationFields(missingAmount, itemHrid, totalRequired, have, queued, reserved, asker, claimed, level),
    };
}

/**
 * How an item the plan crafts is made, read off the game's own action now.
 * @param {Object<string, string>|null|undefined} crafts - Item to the action that makes it, from a priced plan
 * @param {string} itemHrid - Item
 * @returns {{actionHrid: string, action: Object, perCraft: number}|null} Null for an item the plan buys
 */
function plannedCraft(crafts, itemHrid) {
    const actionHrid = crafts?.[itemHrid];
    const action = actionHrid ? dataManager.getActionDetails(actionHrid) : null;
    const output = action?.outputItems?.find((item) => item.itemHrid === itemHrid);
    return output ? { actionHrid, action, perCraft: output.count > 0 ? output.count : 1 } : null;
}

/**
 * {@link expandCrafts} for a list's crafts, with the counts the player's rounding mode asks for.
 * @param {Object<string, string>} crafts - Item to the action that makes it
 * @param {Array<[string, number]>} roots - The items wanted and the units of each
 * @param {(itemHrid: string) => number} stockOf - Held units of a crafted item the plan may use
 * @returns {Object} As there
 */
function expandListCrafts(crafts, roots, stockOf) {
    const mode = getArtisanMaterialMode();
    return expandCrafts(roots, {
        craftOf: (itemHrid) => plannedCraft(crafts, itemHrid),
        inputsOf: ({ action }, actions) => {
            const bonus = calculateArtisanBonus(action, { worstCase: usesWorstCaseRounding(mode, actions) });
            return (action.inputItems || []).map((item) => [
                item.itemHrid,
                calculateTotalRequired(item.count || item.amount || 1, bonus, actions, mode),
            ]);
        },
        stockOf,
    });
}

/**
 * Take a list's own enhancing out of the queue's tally: the copy on the bench is still its base, and what the row
 * spends is what the list asked for. The whole row, since it works on that one copy and stops at its target, however
 * many attempts it was given.
 * @param {QueuedMaterials} queue - Every queued action's use, changed in place
 * @param {Object} base - The list's base, enhanced before the craft
 * @param {number} count - Bases needed
 */
function takeOutOwnEnhancing(queue, base, count) {
    let copies = count;
    for (const row of dataManager.getCurrentActions() || []) {
        const { itemHrid, level } = parseItemHash(row.primaryItemHash);
        const attempts = row.hasMaxCount ? row.maxCount - row.currentCount : 0;
        if (itemHrid !== base.itemHrid || !(attempts > 0) || !(copies > 0)) continue;
        // A copy below the one the plan starts from is another
        if (level < (base.startLevel || 0) || level >= base.targetLevel) continue;
        if (!String(row.actionHrid).startsWith('/actions/enhancing/')) continue;
        copies--;
        const spent = new QueuedMaterials();
        addQueuedHashConsumption(spent, row, null, attempts);
        for (const [key, units] of spent) queue.set(key, Math.max(0, (queue.get(key) || 0) - units));
    }
}

export function calculateMaterialRequirements(actionHrid, numActions, accountForQueue = false, options = {}) {
    // Which of the base's crafts are still to do depends on what is in the bag, and what is free there on whose
    // queued crafts those are. So once as if every queued craft of the plan were the list's, then with only the
    // ones that count found still needed: another copy queued for something else keeps its materials
    const all = countMaterials(actionHrid, numActions, accountForQueue, options, null);
    return all.ownCrafts
        ? countMaterials(actionHrid, numActions, accountForQueue, options, all.ownCrafts).materials
        : all.materials;
}

/**
 * The body of {@link calculateMaterialRequirements}, for one reading of which queued crafts are the list's own.
 * @param {string} actionHrid - As there
 * @param {number} numActions - As there
 * @param {boolean} accountForQueue - As there
 * @param {Object} options - As there
 * @param {Map<string, Object<string, number>>|null} ownCrafts - What the list's own crafts use; null for a full set
 * @returns {{materials: Array<Object>, ownCrafts: Map|null}} The lines, and what the crafts still needed use (null
 *   when the queue is not counted)
 */
function countMaterials(
    actionHrid,
    numActions,
    accountForQueue,
    { ownerId = null, upgradeItemLevel = 0, upgradeBaseAcquisition = null, loadoutId = null, claimed = null },
    ownCrafts
) {
    const actionDetails = dataManager.getActionDetails(actionHrid);
    const inventory = dataManager.getInventory() || [];

    if (!actionDetails) {
        return { materials: [], ownCrafts: null };
    }

    // This transient descriptor is supplied only by route-aware callers. It names
    // the physical input, not a promise that a lower copy already meets the recipe.
    const acquisition =
        upgradeBaseAcquisition?.itemHrid === actionDetails.upgradeItemHrid ? upgradeBaseAcquisition : null;
    const ownedBase = acquisition?.kind === 'owned' || acquisition?.kind === 'owned-enhance';
    const baseCrafts =
        !ownedBase && plannedCraft(acquisition?.baseCrafts, actionDetails.upgradeItemHrid)
            ? acquisition.baseCrafts
            : null;
    const inputCrafts = upgradeBaseAcquisition?.inputCrafts || null;
    // The recipe's other materials are named by one plan, so an item is made one way for all of them
    const crafts = baseCrafts || inputCrafts ? { ...inputCrafts, ...baseCrafts } : null;
    if (acquisition) upgradeItemLevel = acquisition.startLevel;
    const artisanMode = getArtisanMaterialMode();

    // Calculate artisan bonus (material reduction from Artisan Tea)
    const artisanBonus = calculateArtisanBonus(actionDetails, {
        worstCase: usesWorstCaseRounding(artisanMode, numActions),
        // The loadout picked in the action panel; without one, the skill's default
        context: loadoutId === null ? null : resolveLoadoutContext(actionDetails.type, loadoutId),
    });

    // Get queued materials if accounting for queue
    // Pass null to get materials for ALL queued actions (not just matching actionHrid)
    let queuedMaterialsMap = accountForQueue ? calculateQueuedMaterialsForAction(null) : new Map();
    const enhancesBase = acquisition?.kind.endsWith('-enhance') === true;
    // A base that keeps its level is usable one past it too, where Blessed Tea can land it
    const topLevel = enhancesBase ? acquisition.targetLevel + 1 : 0;
    if (enhancesBase && accountForQueue) takeOutOwnEnhancing(queuedMaterialsMap, acquisition, numActions);
    // What the plan crafts for this craft: the recipe's inputs first, then its base
    const roots = [];
    for (const input of actionDetails.inputItems || []) {
        if (!plannedCraft(inputCrafts, input.itemHrid)) continue;
        const each = input.count || input.amount || 1;
        roots.push([input.itemHrid, calculateTotalRequired(each, artisanBonus, numActions, artisanMode)]);
    }
    const inputRoots = new Map(roots);
    if (baseCrafts) roots.push([acquisition.itemHrid, numActions]);
    if (crafts && accountForQueue) {
        const own = new Map(ownCrafts || expandListCrafts(crafts, roots, () => 0).used);
        for (let level = 0; baseCrafts && level <= topLevel; level++) {
            const key = level > 0 ? `${acquisition.itemHrid}@${level}` : acquisition.itemHrid;
            own.set(key, { [actionHrid]: numActions });
        }
        queuedMaterialsMap = queuedMaterialsMap.without(own);
    }
    // A claim made for one of the list's own crafts is for the same work
    const forAction = crafts ? [actionHrid, ...new Set(Object.values(crafts))] : actionHrid;

    const materials = [];
    // Running per-item claim shared across both loops below. An item that is both
    // a regular input and the upgrade item (every advanced+ charm) gets two lines
    // — the DOM has two separate slots to annotate — but only one pool of stock;
    // see buildMaterialLine.
    const claimedByItem = new Map(claimed);

    // Process regular input items first
    if (actionDetails.inputItems && actionDetails.inputItems.length > 0) {
        for (const input of actionDetails.inputItems) {
            // Counted below, down to what it is made from
            if (inputRoots.has(input.itemHrid)) continue;
            const basePerAction = input.count || input.amount || 1;

            // Calculate total materials needed for requested actions
            const totalRequired = calculateTotalRequired(basePerAction, artisanBonus, numActions, artisanMode);

            // Only count unenhanced items — enhanced copies are distinct items the player
            // would not want consumed as crafting materials. Bought-but-unclaimed
            // units on the player's own buy orders count too (see unclaimedBoughtCount).
            const line = buildMaterialLine(input.itemHrid, totalRequired, {
                inventory,
                queuedMaterialsMap,
                ownerId,
                actionHrid: forAction,
                isUpgradeItem: false,
                claimedByItem,
            });
            if (line) materials.push(line);
        }
    }

    // Process upgrade item at the end (if exists). Upgrade items always need
    // exactly 1 per action, no artisan reduction. When it is also one of the
    // inputs above, claimedByItem already carries that line's requirement, so
    // this one is checked against only what is left. A base to craft comes last, below.
    if (actionDetails.upgradeItemHrid && !baseCrafts) {
        const line = buildMaterialLine(actionDetails.upgradeItemHrid, numActions, {
            inventory,
            queuedMaterialsMap,
            ownerId,
            actionHrid,
            isUpgradeItem: true,
            claimedByItem,
            upgradeItemLevel,
            ownedBase,
            sourceLocation: acquisition?.sourceLocation,
        });
        if (line) {
            if (acquisition) {
                line.acquisition = {
                    kind: acquisition.kind,
                    startLevel: acquisition.startLevel,
                    targetLevel: acquisition.targetLevel,
                };
                line.requiresEnhancement = enhancesBase;
                // An owned copy disappearing/being reserved invalidates this route.
                // Never silently replace it with a purchase absent from its quote.
                if (ownedBase) {
                    line.acquisitionUnavailable = line.missing > 0;
                    line.isTradeable = false;
                }
            }
            materials.push(line);
        }
    }

    /** Add a stage's need for an item to the recipe's own line for it, or give it one: its stock counts once */
    const addStage = (itemHrid, required, stage) => {
        const existing = materials.find((line) => line.itemHrid === itemHrid && !(line.enhancementLevel > 0));
        if (existing) {
            // Recipe and enhancement may spend the same shard or +0 protection.
            // Count stock once, and retain the two stages for the explanation.
            existing.recipeRequired ??= existing.required;
            existing[stage] = (existing[stage] || 0) + required;
            existing.required += required;
            existing.missing = Math.max(0, existing.required - existing.available);
            claimedByItem.set(itemHrid, (claimedByItem.get(itemHrid) || 0) + required);
            const queuedBy = existing.queued > 0 ? queuedMaterialsMap.byAction(itemHrid) : null;
            const asker = { excludeOwner: ownerId, forAction, ...(queuedBy ? { queuedBy } : {}) };
            const reserved = ownerId ? reservedElsewhere(itemHrid, 0, asker) : 0;
            Object.assign(
                existing,
                reservationFields(
                    existing.missing,
                    itemHrid,
                    existing.required,
                    existing.have,
                    existing.queued,
                    reserved,
                    asker
                )
            );
        } else {
            const line = buildMaterialLine(itemHrid, required, {
                inventory,
                queuedMaterialsMap,
                ownerId,
                actionHrid: forAction,
                isUpgradeItem: false,
                claimedByItem,
            });
            if (line) materials.push({ ...line, recipeRequired: 0, [stage]: required });
        }
    };

    /** What an item held here would add to the list: its stock, less what the lines so far take */
    const stockLine = (itemHrid, level = 0) =>
        buildMaterialLine(itemHrid, 0, {
            inventory,
            queuedMaterialsMap,
            ownerId,
            actionHrid: forAction,
            isUpgradeItem: level > 0,
            claimedByItem,
            upgradeItemLevel: level,
        });

    // A crafted base already part of the way up needs only the rest of its enhancing
    const heldAt = [];
    for (let level = topLevel; baseCrafts && level > acquisition.startLevel; level--) {
        const copies = Math.min(numActions - heldAt.length, stockLine(acquisition.itemHrid, level)?.available || 0);
        for (let copy = 0; copy < copies; copy++) heldAt.push(level);
    }
    const enhancing = acquisition?.enhancementMaterials || [];
    const left = heldAt.length ? enhancingLeft(acquisition, heldAt, numActions) : null;
    for (const [index, input] of enhancing.entries()) {
        if (!(input.count > 0) || input.itemHrid === '/items/coin') continue;
        // The protection comes after what every attempt takes
        const isProtection = index === enhancing.length - 1 && input.itemHrid === acquisition.protectionItemHrid;
        const copies = left ? left[isProtection ? 'protections' : 'attempts'] : numActions;
        addStage(input.itemHrid, Math.ceil(input.count * copies - 1e-9), 'enhancementRequired');
    }

    let crafting = null;
    if (roots.length) {
        // Last, so held copies go to the lines that buy the same item first and only what is left counts here.
        // Which copies were crafted is not known, and a guess changes the total while the list is being bought
        const baseHrid = baseCrafts ? actionDetails.upgradeItemHrid : null;
        // A base being enhanced for this craft is still the base. The highest copies first, as for the enhancing left,
        // and one a craft: what else is made from this item takes +0 copies
        const stock = { have: 0, queued: 0, available: 0 };
        const enhancedCopies = [];
        for (let level = topLevel; baseHrid && level >= 0; level--) {
            const line = stockLine(baseHrid, level);
            const free = line?.available || 0;
            const count = level > 0 ? Math.min(free, numActions - stock.available) : free;
            stock.have += line?.have || 0;
            stock.queued += line?.queued || 0;
            stock.available += count;
            if (level > 0 && count > 0) enhancedCopies.push({ enhancementLevel: level, count });
        }
        const spareOf = (itemHrid) => (itemHrid === baseHrid ? stock.available : stockLine(itemHrid)?.available || 0);
        const plan = expandListCrafts(crafts, roots, spareOf);
        const { bought, drawn } = plan;
        const steps = plan.steps.map(({ itemHrid, count }) => ({ itemHrid, count }));
        if (accountForQueue) crafting = plan.used;
        for (const [itemHrid, required] of bought) addStage(itemHrid, required, 'baseRequired');
        // What is crafted is not for sale here, but what is held of it is this list's to keep
        for (const [itemHrid, units] of drawn) {
            const line = stockLine(itemHrid);
            const isBase = itemHrid === baseHrid;
            // What the craft itself takes; a part made on the way is only held or not
            const wanted = (inputRoots.get(itemHrid) || 0) + (isBase ? numActions : 0);
            if (!line || !(wanted > 0 || units > 0)) continue;
            materials.push({
                ...line,
                ...(isBase ? stock : {}),
                required: Math.max(wanted, units),
                missing: Math.max(0, wanted - units),
                isTradeable: false,
                isUpgradeItem: isBase,
                crafted: true,
                craftSteps: steps,
                ...(isBase
                    ? {
                          heldLevel: enhancedCopies[0]?.enhancementLevel || 0,
                          // Which of the units taken are not +0 copies: each level is its own stock to claim
                          ...(enhancedCopies.length ? { enhancedCopies } : {}),
                          requiresEnhancement: enhancesBase,
                          acquisition: {
                              kind: acquisition.kind,
                              startLevel: acquisition.startLevel,
                              targetLevel: acquisition.targetLevel,
                          },
                      }
                    : {}),
            });
        }
    }
    return { materials, ownCrafts: crafting };
}

/**
 * Combine rows for the same item at the same enhancement level into one, for workflows that buy each
 * item once (one marketplace tab per item). A recipe can list an item twice (charms need the previous
 * tier as an input and as the upgrade item). The rows already share one stock (see buildMaterialLine's
 * claimedByItem), so required and missing add up and the stock figures are counted once.
 *
 * Rows of one item at different enhancement levels stay separate (different stacks). So do rows that
 * carry an owned-copy route (`acquisition`), are owned inputs or are `crafted` on the way: those draw on a
 * different stock than a bought row of the same item, or are not bought.
 *
 * @param {Array<Object>} materials - Rows from a material calculator
 * @returns {Array<Object>} One row per item and level, in first-seen order; the input rows are not mutated
 */
export function mergeMaterialsByItem(materials) {
    const merged = new Map();
    const out = [];
    for (const material of materials || []) {
        if (!material?.itemHrid || material.acquisition || material.ownedInput || material.crafted) {
            out.push(material);
            continue;
        }
        const key = `${material.itemHrid}@${material.enhancementLevel || 0}`;
        const existing = merged.get(key);
        if (!existing) {
            const row = { ...material };
            merged.set(key, row);
            out.push(row);
            continue;
        }
        existing.required += material.required;
        existing.missing += material.missing;
        if (material.openFilled) existing.openFilled = (existing.openFilled || 0) + material.openFilled;
        existing.isUpgradeItem = Boolean(existing.isUpgradeItem && material.isUpgradeItem);
        if (material.reserved > (existing.reserved || 0)) existing.reserved = material.reserved;
        if (!existing.reservedNote && material.reservedNote) existing.reservedNote = material.reservedNote;
    }
    return out;
}

/**
 * Calculate artisan bonus (material reduction) for an action
 * With Invigoration (talisman, cooking and brewing) the reduction is the expected one over its two outcomes; a caller
 * that bills every craft rounded up asks for `worstCase` and gets the outcome that saves least.
 * @param {Object} actionDetails - Action details from game data
 * @param {{worstCase?: boolean, context?: {equipment: Map, drinks: Array}|null}} [options] - `context`: the gear
 *   and drinks to read (a queued entry's own loadout); left out, the per-skill pick of `resolveActionContext`
 * @returns {number} Artisan bonus (0-1 decimal, e.g., 0.1129 for 11.29% reduction)
 */
export function calculateArtisanBonus(actionDetails, { worstCase = false, context = null } = {}) {
    try {
        const gameData = dataManager.getInitClientData();
        if (!gameData) {
            return 0;
        }

        const { equipment, drinks: activeDrinks } = context ?? resolveActionContext(actionDetails.type);
        const itemDetailMap = gameData.itemDetailMap || {};

        return artisanBonusFor({
            equipment,
            drinks: activeDrinks,
            itemDetailMap,
            actionType: actionDetails.type,
            outcome: worstCase ? 'normal' : undefined,
        });
    } catch (error) {
        console.error('[Material Calculator] Error calculating artisan bonus:', error);
        return 0;
    }
}

/**
 * Returns true if artisan tea is selected in a drink slot but has 0 quantity in inventory.
 * Used to warn the user that material counts reflect no artisan reduction.
 * @param {string} actionHrid
 * @param {number|null} [loadoutId] - The panel's Loadout pick; without one, the skill's slots
 * @returns {boolean}
 */
export function isArtisanTeaOutOfStock(actionHrid, loadoutId = null) {
    try {
        const actionDetails = dataManager.getActionDetails(actionHrid);
        if (!actionDetails) return false;

        const gameData = dataManager.getInitClientData();
        if (!gameData) return false;

        const itemDetailMap = gameData.itemDetailMap || {};

        // Raw slotted drinks (ignoring stock)
        const rawDrinks =
            loadoutId === null
                ? dataManager.getActionDrinkSlots(actionDetails.type)
                : loadoutDrinks(actionDetails.type, loadoutId);
        if (!rawDrinks?.length) return false;

        // In-stock drinks come from resolveActionContext (already filtered)
        const { equipment, drinks: inStockDrinks } =
            loadoutId === null
                ? resolveActionContext(actionDetails.type)
                : resolveLoadoutContext(actionDetails.type, loadoutId);
        const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);

        return (
            parseArtisanBonus(rawDrinks, itemDetailMap, drinkConcentration) > 0 &&
            parseArtisanBonus(inStockDrinks, itemDetailMap, drinkConcentration) === 0
        );
    } catch (error) {
        console.error('[Material Calculator] Error checking artisan tea stock:', error);
        return false;
    }
}

/**
 * One Markov-chain run for the enhancement range, shared by the material bill and the attempts readout.
 * @param {Object} itemDetails - Game item details
 * @param {number} startLevel - Current enhancement level
 * @param {number} targetLevel - Target enhancement level
 * @param {number} protectFromLevel - Level at which protection begins (0 = never)
 * @param {string|null} [protectionItemHrid] - Item spent as protection; Conservation never keeps a Mirror
 * @returns {Object} calculateEnhancement result
 */
function runEnhancementCalc(itemDetails, startLevel, targetLevel, protectFromLevel, protectionItemHrid = null) {
    const params = getEnhancingParams();
    const effectiveProtect = protectFromLevel >= 2 && protectFromLevel <= targetLevel ? protectFromLevel : 0;
    return calculateEnhancement({
        enhancingLevel: params.enhancingLevel,
        houseLevel: params.houseLevel,
        toolBonus: params.toolBonus,
        speedBonus: params.speedBonus,
        itemLevel: itemDetails.itemLevel || 1,
        targetLevel: targetLevel,
        startLevel: startLevel,
        protectFrom: effectiveProtect,
        blessedTea: params.teas.blessed,
        guzzlingBonus: params.guzzlingBonus,
        blessedTeaBonus: params.blessedTeaBonus,
        conservation: protectionKeepChance(params.conservation, protectionItemHrid),
    });
}

/**
 * How many whole enhancing runs are left when some of the copies are already part of the way up.
 * @param {Object} acquisition - The base's descriptor, whose materials are for one run from its start level
 * @param {number[]} heldAt - The level of each such copy
 * @param {number} copies - Copies wanted in all
 * @returns {{attempts: number, protections: number}} Runs' worth of attempts and of protections
 */
function enhancingLeft({ itemHrid, startLevel, targetLevel, protectFrom, protectionItemHrid }, heldAt, copies) {
    const details = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid] || {};
    const runFrom = (level) => runEnhancementCalc(details, level, targetLevel, protectFrom || 0, protectionItemHrid);
    const whole = runFrom(startLevel);
    const left = { attempts: copies - heldAt.length, protections: copies - heldAt.length };
    for (const level of heldAt) {
        if (level >= targetLevel) continue;
        const rest = runFrom(level);
        left.attempts += whole.attempts > 0 ? rest.attempts / whole.attempts : 1;
        left.protections += whole.protectionCount > 0 ? rest.protectionCount / whole.protectionCount : 1;
    }
    return left;
}

const PHILOSOPHERS_MIRROR_HRID = '/items/philosophers_mirror';

/**
 * The bill of a mirror run: a mirror and a copy one level lower (the unrefined base item for a refined one)
 * per mirrored action, the enhancement costs of any ordinary action, and one unspent copy for each of those.
 * @returns {Array<Object>} Lines like the other bills'; a copy above +0 carries its `enhancementLevel`
 */
function mirrorRunRequirements(itemHrid, startLevel, targetLevel, protectFromLevel, repeatCount, ownerId, copies) {
    const itemDetailMap = dataManager.getInitClientData().itemDetailMap;
    const itemDetails = itemDetailMap[itemHrid];
    const steps = mirrorRunSteps({
        itemHrid,
        itemDetails,
        startLevel,
        targetLevel,
        protectFrom: protectFromLevel,
        maxActions: repeatCount ?? Infinity,
    });
    const mirrored = steps.filter((step) => step.mirrored).map((step) => step.level);
    const ordinary = steps.filter((step) => !step.mirrored).map((step) => step.level);
    const copyHrid = itemDetails.baseItemHrids?.[0] || itemHrid;
    const inventory = dataManager.getInventory() || [];
    // A goal enhancing this item reserved these very materials: its claim is not someone else's here
    const asker = { excludeOwner: ownerId, enhancing: itemHrid };
    const materials = [];

    const add = (hrid, level, required) => {
        const details = itemDetailMap[hrid];
        if (!details || !(required > 0)) return;
        const held = (level > 0 ? 0 : unclaimedBoughtCount(hrid)) + heldInBag(inventory, hrid, level);
        // The items on the bench are not spare copies of themselves
        const have = hrid === itemHrid && level === startLevel ? Math.max(0, held - copies) : held;
        const available = ownerId ? effectiveInventory(hrid, level, { ...asker, held: have }) : have;
        const missing = Math.max(0, required - available);
        const reserved = ownerId ? reservedElsewhere(hrid, level, asker) : 0;
        const reservedNote = missing > 0 && have >= required ? shortfallNote(missing, hrid, level, asker) : '';
        materials.push({
            itemHrid: hrid,
            itemName: level > 0 ? `${details.name} +${level}` : details.name,
            ...(level > 0 ? { enhancementLevel: level } : {}),
            required,
            have,
            queued: 0,
            available,
            missing,
            ...(reserved > 0 ? { reserved } : {}),
            ...(reservedNote ? { reservedNote } : {}),
            isTradeable: details.isTradable === true,
            isUpgradeItem: false,
        });
    };

    for (const cost of itemDetails.enhancementCosts || []) {
        if (cost.itemHrid === '/items/coin') continue;
        add(cost.itemHrid, 0, Math.ceil(cost.count * ordinary.length) * copies);
    }
    add(PHILOSOPHERS_MIRROR_HRID, 0, mirrored.length * copies);
    // A copy that is only held is not spent, so one serves every item taken to the target
    for (const level of ordinary) add(copyHrid, level - 1, 1);
    for (const level of mirrored) add(copyHrid, level - 1, copies);

    return materials;
}

/**
 * Whole attempts the enhancement bill covers when Repeat is infinite: the expected attempts, rounded up.
 * @param {string} itemHrid - Item HRID being enhanced
 * @param {number} startLevel - Current enhancement level
 * @param {number} targetLevel - Target enhancement level
 * @param {number} protectFromLevel - Level at which protection begins (0 = never)
 * @param {string|null} [protectionItemHrid] - With a Philosopher's Mirror: one action per level, none at +0
 * @returns {number|null} Whole attempts, or null when the item cannot be computed
 */
export function calculateEnhancementWholeAttempts(
    itemHrid,
    startLevel,
    targetLevel,
    protectFromLevel,
    protectionItemHrid = null
) {
    const itemDetails = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
    if (!itemDetails) return null;
    if (protectionItemHrid === PHILOSOPHERS_MIRROR_HRID) {
        return mirrorRunSteps({
            itemHrid,
            itemDetails,
            startLevel,
            targetLevel,
            protectFrom: protectFromLevel,
        }).length;
    }
    const calc = runEnhancementCalc(itemDetails, startLevel, targetLevel, protectFromLevel);
    return Math.ceil(calc.attempts - 1e-9);
}

/**
 * Calculate material requirements for enhancement actions
 * Uses Markov chain statistics to determine expected materials needed
 * @param {string} itemHrid - Item HRID being enhanced
 * @param {number} startLevel - Current enhancement level (0-19)
 * @param {number} targetLevel - Target enhancement level (1-20)
 * @param {string|null} protectionItemHrid - Protection item HRID or null
 * @param {number} protectFromLevel - Level at which protection begins (0 = never)
 * @param {number} [repeatCount] - Optional explicit repeat count
 * @param {string|null} [ownerId] - Reservation owner whose claims should not reduce availability
 * @param {number} [copies] - Copies of the item taken to the target (default 1). Per-material totals and
 *   protection scale by this; what is held counts once against the combined total.
 * @returns {Array<Object>} Array of material requirement objects (same format as calculateMaterialRequirements)
 */
export function calculateEnhancementMaterialRequirements(
    itemHrid,
    startLevel,
    targetLevel,
    protectionItemHrid,
    protectFromLevel,
    repeatCount,
    ownerId = null,
    copies = 1
) {
    const gameData = dataManager.getInitClientData();
    if (!gameData) {
        return [];
    }

    const itemDetails = gameData.itemDetailMap[itemHrid];
    if (!itemDetails) {
        return [];
    }

    const copyCount = Math.max(1, Math.floor(Number(copies)) || 1);

    if (protectionItemHrid === PHILOSOPHERS_MIRROR_HRID) {
        return mirrorRunRequirements(
            itemHrid,
            startLevel,
            targetLevel,
            protectFromLevel,
            repeatCount,
            ownerId,
            copyCount
        );
    }

    const enhancementCosts = itemDetails.enhancementCosts || [];
    if (enhancementCosts.length === 0) {
        return [];
    }

    const calc = runEnhancementCalc(itemDetails, startLevel, targetLevel, protectFromLevel, protectionItemHrid);

    // A goal enhancing this item reserved these very materials: its claim is not someone else's here
    const asker = { excludeOwner: ownerId, enhancing: itemHrid };

    const inventory = dataManager.getInventory() || [];
    const materials = [];

    // Attempts are whole actions: round the expected count up before multiplying, so the
    // totals are always a multiple of the per-attempt cost. The epsilon keeps a count that
    // is a whole number plus float noise from buying a spare attempt.
    const wholeAttempts = Math.ceil((repeatCount ?? calc.attempts) - 1e-9);
    // A line's total is read back out of a data attribute with parseInt; at 1e21 and past, String() writes
    // "1e+21", which reads as 1. Capped at the largest exact integer, it is always plain digits.

    // The +0 copies on the enhancement bench, one per copy taken to the target: they cannot also be spent as a
    // material (a Trainee charm is enhanced with more of itself) or as protection
    const benchCopies = (hrid) => (hrid === itemHrid && startLevel === 0 ? copyCount : 0);

    // Process enhancement cost materials
    for (const cost of enhancementCosts) {
        // Skip coins — not tradeable, auto-deducted by the game
        if (cost.itemHrid === '/items/coin') {
            continue;
        }

        const matDetails = gameData.itemDetailMap[cost.itemHrid];
        if (!matDetails) {
            continue;
        }

        const totalQuantity = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(cost.count * wholeAttempts) * copyCount);
        const held = unclaimedBoughtCount(cost.itemHrid) + heldInBag(inventory, cost.itemHrid);
        const have = Math.max(0, held - benchCopies(cost.itemHrid));
        const available = ownerId ? effectiveInventory(cost.itemHrid, 0, { ...asker, held: have }) : have;
        const missing = Math.max(0, totalQuantity - available);
        const reserved = ownerId ? reservedElsewhere(cost.itemHrid, 0, asker) : 0;
        const reservedNote =
            missing > 0 && have >= totalQuantity ? shortfallNote(missing, cost.itemHrid, 0, asker) : '';

        materials.push({
            itemHrid: cost.itemHrid,
            itemName: matDetails.name,
            required: totalQuantity,
            have: have,
            queued: 0,
            available: available,
            missing: missing,
            ...(reserved > 0 ? { reserved } : {}),
            ...(reservedNote ? { reservedNote } : {}),
            isTradeable: matDetails.isTradable === true,
            isUpgradeItem: false,
        });
    }

    // Add protection item if applicable
    if (calc.protectionCount > 0 && protectionItemHrid) {
        // Protections scale with the attempts bought for, as the materials do: expected protections
        // per expected attempt, times the attempts shown (no change when the attempts are the expected ones)
        const protectionPerCopy =
            repeatCount != null && calc.attempts > 0
                ? (calc.protectionCount * wholeAttempts) / calc.attempts
                : calc.protectionCount;
        const totalProtection = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(protectionPerCopy - 1e-9) * copyCount);
        const protDetails = gameData.itemDetailMap[protectionItemHrid];

        if (protDetails) {
            const held = unclaimedBoughtCount(protectionItemHrid) + heldInBag(inventory, protectionItemHrid);
            const have = Math.max(0, held - benchCopies(protectionItemHrid));
            const free = ownerId ? effectiveInventory(protectionItemHrid, 0, { ...asker, held: have }) : have;
            // The same item as a material above took its share of the one stock first
            const spoken = materials
                .filter((line) => line.itemHrid === protectionItemHrid)
                .reduce((sum, line) => sum + line.required, 0);
            const available = Math.max(0, free - spoken);
            const missing = Math.max(0, totalProtection - available);
            const reserved = ownerId ? reservedElsewhere(protectionItemHrid, 0, asker) : 0;
            const reservedNote =
                missing > 0 && have - spoken >= totalProtection
                    ? shortfallNote(missing, protectionItemHrid, 0, asker)
                    : '';

            materials.push({
                itemHrid: protectionItemHrid,
                itemName: protDetails.name,
                required: totalProtection,
                have: have,
                queued: 0,
                available: available,
                missing: missing,
                ...(reserved > 0 ? { reserved } : {}),
                ...(reservedNote ? { reservedNote } : {}),
                isTradeable: protDetails.isTradable === true,
                isUpgradeItem: false,
            });
        }
    }

    return materials;
}
