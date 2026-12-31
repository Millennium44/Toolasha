/**
 * Which entries of a custom inventory tab the alchemy queue walk can take, which action it picks for each and in
 * what order. A tab sorted by alchemy profit (market) asks the same, so it stands in the order the walk queues.
 *
 * Read by two bundles: the tab header (market) asks whether to draw its "Queue alchemy" button, and the walk
 * (actions) builds its steps from the same answer, so both agree on what counts. Functions over the game data the
 * data manager holds and the market's buy offers; no module state, so a copy per bundle is harmless.
 */

import dataManager from '../core/data-manager.js';
import { resolveStoredHrid } from './talisman-belt-aliases.js';
import { profitToBuyers, resultBacking, saleBuyers } from './alchemy-buyers.js';

/** The transmute action, one action for every item */
export const TRANSMUTE_ACTION = '/actions/alchemy/transmute';
/** The alchemy actions the walk may queue, in the order a tie between them is broken */
export const ALCHEMY_ACTION_TYPES = ['coinify', 'decompose', 'transmute'];

/**
 * The action hrid of an alchemy tab.
 * @param {string} type - coinify, decompose or transmute
 * @returns {string}
 */
export function alchemyActionHrid(type) {
    return `/actions/alchemy/${type}`;
}

/**
 * The alchemy actions an item has, in tie-break order (the profit calculator's own tests for each).
 * @param {Object|null|undefined} details - The item's game details
 * @returns {Array<'coinify'|'decompose'|'transmute'>}
 */
export function availableAlchemyActions(details) {
    const alchemy = details?.alchemyDetail;
    if (!alchemy) return [];
    const types = [];
    if (alchemy.isCoinifiable === true) types.push('coinify');
    if (alchemy.decomposeItems) types.push('decompose');
    if (alchemy.transmuteDropTable) types.push('transmute');
    return types;
}
/** The custom tabs' line-break marker (custom-tabs-data.js LINEBREAK_HRID), not an item */
const LINEBREAK_HRID = '__linebreak__';
const INVENTORY = '/item_locations/inventory';

/**
 * Split a stored tab entry into its base item and `+N` level.
 * @param {string} entry - e.g. `/items/foo` or `/items/foo+3`
 * @returns {{hrid: string, level: number}}
 */
function splitEntry(entry) {
    const match = /^(.*?)\+(\d+)$/.exec(entry);
    return match ? { hrid: match[1], level: Number(match[2]) } : { hrid: entry, level: 0 };
}

/**
 * How many of an item sit in the bag, plain (+0) copies and enhanced ones apart.
 * @param {string} hrid
 * @param {Array} inventory - `dataManager.getInventory()`
 * @returns {{plain: number, enhanced: number}}
 */
export function heldCounts(hrid, inventory = dataManager.getInventory?.() || []) {
    let plain = 0;
    let enhanced = 0;
    for (const item of inventory) {
        if (!item || item.itemHrid !== hrid) continue;
        if ((item.itemLocationHrid || INVENTORY) !== INVENTORY) continue;
        const count = Number(item.count) || 0;
        if (Number(item.enhancementLevel) > 0) enhanced += count;
        else plain += count;
    }
    return { plain, enhanced };
}

/**
 * Sort a tab's entries, in tab order, into items the walk can take and items it skips (with the reason).
 *
 * A `+N` entry is skipped (the walk queues +0 stacks), and so is an item with no alchemy action, one not
 * in the bag as a +0 stack, and a second entry naming an item already taken. Line breaks are not items. The alchemy
 * level check needs the calculator and is the walk's, not this list's.
 *
 * @param {Array<string>} entries - The tab's own `items`
 * @param {Array} [inventory] - Defaults to the data manager's
 * @returns {{items: Array<{hrid: string, name: string, held: number, actions: string[]}>, skipped: Array<{hrid: string, name: string,
 *   reason: string, code?: 'missing'}>}} `code: 'missing'`: no copy of any level is in the inventory
 */
export function classifyTransmuteEntries(entries, inventory = dataManager.getInventory?.() || []) {
    const items = [];
    const skipped = [];
    const seen = new Set();
    const known = (hrid) => Boolean(dataManager.getItemDetails?.(hrid));
    for (const raw of entries || []) {
        if (typeof raw !== 'string' || !raw || raw === LINEBREAK_HRID) continue;
        const entry = resolveStoredHrid(raw, (key) => known(splitEntry(key).hrid));
        const { hrid, level } = splitEntry(entry);
        const details = dataManager.getItemDetails?.(hrid);
        const name = details?.name || hrid.replace('/items/', '').replace(/_/g, ' ');
        if (level > 0) {
            skipped.push({ hrid, name: `${name} +${level}`, reason: 'enhanced — only +0 stacks are queued' });
            continue;
        }
        if (seen.has(hrid)) continue;
        seen.add(hrid);
        const actions = availableAlchemyActions(details);
        if (actions.length === 0) {
            skipped.push({ hrid, name, reason: 'has no alchemy action' });
            continue;
        }
        const { plain, enhanced } = heldCounts(hrid, inventory);
        if (plain <= 0) {
            if (enhanced > 0) skipped.push({ hrid, name, reason: 'only enhanced copies are held' });
            else skipped.push({ hrid, name, reason: 'not in the inventory', code: 'missing' });
            continue;
        }
        items.push({ hrid, name, held: plain, actions });
    }
    return { items, skipped };
}

/**
 * Whether a tab holds at least one item the walk could take: the header's test for drawing its button.
 * @param {Array<string>} entries - The tab's own `items`
 * @returns {boolean}
 */
export function hasTransmutableEntry(entries) {
    return classifyTransmuteEntries(entries).items.length > 0;
}

/**
 * Why an item cannot be put through an alchemy action at this character's alchemy level, or '' when it can.
 * @param {string} type - coinify, decompose or transmute
 * @param {string} hrid
 * @param {Object} calculator - The alchemy profit calculator of the caller's bundle
 * @returns {string}
 */
export function alchemyActionBlock(type, hrid, calculator) {
    const gameData = dataManager.getInitClientData?.();
    const requirement = gameData?.actionDetailMap?.[alchemyActionHrid(type)]?.levelRequirement;
    const level = dataManager.getSkills?.()?.find((skill) => skill.skillHrid === '/skills/alchemy')?.level || 1;
    if (requirement?.skillHrid === '/skills/alchemy' && level < (requirement.level || 1)) {
        return `needs Alchemy level ${requirement.level} to ${type}`;
    }
    try {
        const details = dataManager.getItemDetails?.(hrid);
        const base = calculator?.baseSuccessRateFor?.(type, details) ?? null;
        const penalty = calculator?.getUnderLevelPenalty?.(details?.itemLevel) ?? 0;
        const rate = calculator?.calculateSuccessRateBreakdown?.(base, 0, null, penalty)?.total;
        if (base !== null && Number.isFinite(rate) && rate <= 0) return 'alchemy level too low to succeed';
    } catch (error) {
        console.error('[AlchemyQueue] Level check failed:', error);
    }
    return '';
}

/** A pick already made gives way only to an action that is better by more than this share of its own figure */
const SWITCH_ABOVE = 0.02;

/**
 * The best alchemy action for an item, ranked as the item tooltip's Profits section ranks its rows: the figures are
 * `calculateAllProfits` under the equipped setup (following the personal-use sell-tax switch), a partial figure (an
 * unpriced output or tea) sorts after every complete one, then higher profit per hour first; a tie keeps the
 * Coinify, Decompose, Transmute order.
 *
 * An action whose outputs somebody would buy near their price (`alchemy-buyers.js`) goes before a richer one nobody
 * would, as long as it earns anything: Coinify needs no buyers, and losing on it is no answer. The richer one is still
 * the pick where it earns no less with everything sold straight to the best buy offers (`toBuyers`). Where no action
 * with real buyers earns, the pick is the one that earns most sold that way, and with none earning so either the best
 * figure (`noneEarns`). `backed` false says the pick's own figure stands on no buyers.
 *
 * `settled` says whether that pick holds whatever the missing prices turn out to be: the winner is complete or a
 * floor, and every other candidate is complete or a ceiling, and no higher than it, or no higher at what buyers pay.
 *
 * @param {string} hrid - The item
 * @param {Array<string>} candidates - The actions the walk may use for it
 * @param {Object} calculator - The alchemy profit calculator of the caller's bundle
 * @param {number} [enhancementLevel=0] - The copy's enhancement level
 * @param {Object|null} [buyers] - From `saleBuyers`, for a caller ranking many items in one pass
 * @param {{action: string, backed: boolean}|null} [current] - The pick a caller already shows: it stays through small
 *   moves, unless it had real buyers and has lost them
 * @returns {{action: string, perHour: number|null, partial: boolean, bound: string, loses: boolean,
 *   settled: boolean, backed: boolean, buyersPay: number|null, toBuyers: boolean, noneEarns: boolean}|null} Null when
 *   no candidate has a figure
 */
export function rankAlchemyActions(
    hrid,
    candidates,
    calculator,
    enhancementLevel = 0,
    buyers = saleBuyers(),
    current = null
) {
    let profits = null;
    try {
        profits = calculator?.calculateAllProfits?.(hrid, enhancementLevel, { honorExcludeSellTax: true }) || null;
    } catch (error) {
        console.error('[AlchemyQueue] Profit figures failed:', error);
    }
    const missingOutput = (p) => (p.unpricedOutputs?.length ?? 0) > 0;
    const missingTea = (p) => Boolean(p.hasMissingPrices);
    const isPartial = (p) => missingTea(p) || missingOutput(p);
    // An unpriced output counts as 0 revenue, so the figure is a floor (the true profit is at least this)
    const isFloor = (p) => missingOutput(p) && !missingTea(p);
    const rows = ALCHEMY_ACTION_TYPES.filter((type) => candidates.includes(type) && profits?.[type])
        .map((type) => ({ type, profit: profits[type] }))
        .filter(({ profit }) => Number.isFinite(profit.profitPerHour));
    // Judged only where it decides something: the richest action is mostly covered already
    const backings = new Map();
    const backingOf = (row) => {
        if (!backings.has(row)) backings.set(row, resultBacking(row.profit, buyers));
        return backings.get(row);
    };
    const byProfit = (a, b) => b.profit.profitPerHour - a.profit.profitPerHour;
    const bestOf = (list) => {
        const complete = list.filter(({ profit }) => !isPartial(profit)).sort(byProfit);
        const bestComplete = complete.length ? complete[0].profit.profitPerHour : -Infinity;
        // A floor above the best complete figure is certainly better, so it ranks first; any other partial is unknown
        // and ranks after every complete one
        const promoted = list
            .filter(({ profit }) => isFloor(profit) && profit.profitPerHour > bestComplete)
            .sort(byProfit);
        const rest = list.filter((row) => !promoted.includes(row) && isPartial(row.profit)).sort(byProfit);
        return [...promoted, ...complete, ...rest][0];
    };
    const richest = bestOf(rows);
    if (!richest) return null;
    const covered = backingOf(richest).backed ? richest : bestOf(rows.filter((row) => backingOf(row).backed));
    const earns = covered?.profit.profitPerHour > 0;
    // An action's own figure with real buyers, else what it earns sold straight to them
    const real = new Map(
        rows.map((row) => [
            row,
            backingOf(row).backed ? row.profit.profitPerHour : (profitToBuyers(row.profit, buyers) ?? -Infinity),
        ])
    );
    // A tea with no price leaves the figure a ceiling, which proves nothing
    const ahead = rows
        .filter((row) => !backingOf(row).backed && !missingTea(row.profit))
        .filter((row) => (earns ? real.get(row) >= real.get(covered) : real.get(row) > 0))
        .sort((a, b) => real.get(b) - real.get(a))[0];
    const boundOf = ({ profit }) =>
        !isPartial(profit) ? '' : isFloor(profit) ? '≥' : missingOutput(profit) ? '~' : '≤';
    // Something earns with real buyers or sold straight to them, so that is what the actions are compared on
    const sold = earns || Boolean(ahead);
    const worth = (row) => (sold ? real.get(row) : row.profit.profitPerHour);
    const best = ahead ?? (earns ? covered : richest);
    const shown = rows.find((row) => row.type === current?.action);
    const holds =
        shown &&
        !(current.backed && !backingOf(shown).backed) &&
        boundOf(shown) === boundOf(best) &&
        (worth(shown) > 0 || !(worth(best) > 0)) &&
        worth(best) - worth(shown) <= Math.abs(worth(shown)) * SWITCH_ABOVE;
    const top = holds ? shown : best;
    const partial = isPartial(top.profit);
    const bound = boundOf(top);
    // A loss is claimed only when every candidate has a complete figure and each is negative
    const loses = candidates.every(
        (type) => profits?.[type] && !isPartial(profits[type]) && profits[type].profitPerHour < 0
    );
    const perHour = top.profit.profitPerHour;
    const settled =
        (bound === '' || bound === '≥') &&
        candidates.every((type) => {
            if (type === top.type) return true;
            const row = rows.find((entry) => entry.type === type);
            // Complete, or an unpriced tea alone (a ceiling)
            if (!row || missingOutput(row.profit)) return false;
            return row.profit.profitPerHour <= perHour || (sold && real.get(row) <= real.get(top));
        });
    const { backed, buyersPay } = backingOf(top);
    return {
        action: top.type,
        perHour,
        partial,
        bound,
        loses,
        settled,
        backed,
        buyersPay,
        toBuyers: !backed && sold,
        // A figure above 0 that lacks a tea's price leaves it open
        noneEarns: !backed && rows.every((row) => !(real.get(row) > 0)),
    };
}

/**
 * Walk steps in the chosen order. "profit" ranks each item by the figure of the action the walk picks for it, with
 * `rankAlchemyActions`' own rule applied across items: floors above the best complete figure, then complete figures
 * (losses included), then other partial figures. Items whose pick nobody would pay for follow in the same order, ahead
 * of any that surely loses, then items with no figure. Ties keep tab order.
 *
 * @param {Array<{hrid: string, actions: string[], tabIndex: number}>} steps
 * @param {'profit'|'tab'|'given'} order
 * @param {Array} all - Every step of the walk: the best complete figure is taken from all of them, so sorting the
 *   steps left does not promote a floor that the whole walk's order did not
 * @param {(step: Object) => Object|null} rankOf - A step's `rankAlchemyActions` answer
 * @returns {Array} A new array of the same steps
 */
export function orderByAlchemyPick(steps, order, all, rankOf) {
    const byTab = [...steps].sort((a, b) => a.tabIndex - b.tabIndex);
    // A 'given' walk's entries are already in the order to keep
    if (order === 'tab' || order === 'given') return byTab;
    const ranks = new Map(all.map((step) => [step, rankOf(step)]));
    const rows = byTab.map((step) => ({ step, rank: ranks.get(step) }));
    const known = rows.filter((row) => row.rank);
    const byProfit = (a, b) => b.rank.perHour - a.rank.perHour;
    const isBacked = (rank) => rank.backed !== false;
    const ordered = (backed) => {
        const list = known.filter((row) => isBacked(row.rank) === backed);
        const complete = list.filter((row) => !row.rank.partial).sort(byProfit);
        const bestComplete = [...ranks.values()].reduce(
            (best, rank) => (rank && !rank.partial && isBacked(rank) === backed ? Math.max(best, rank.perHour) : best),
            -Infinity
        );
        const promoted = list.filter((row) => row.rank.bound === '≥' && row.rank.perHour > bestComplete).sort(byProfit);
        const rest = list.filter((row) => row.rank.partial && !promoted.includes(row)).sort(byProfit);
        return [...promoted, ...complete, ...rest];
    };
    const unknown = rows.filter((row) => !row.rank);
    const covered = ordered(true);
    const asked = ordered(false);
    // A sure loss with buyers is no better than a profit without them
    const loses = ({ rank }) => rank.perHour < 0 && (rank.bound || '≤') === '≤';
    const ranked = [...covered, ...asked];
    const inOrder = [...ranks.values()].some((rank) => rank && !isBacked(rank))
        ? [...ranked.filter((row) => !loses(row)), ...ranked.filter(loses).sort(byProfit)]
        : ranked;
    return [...inOrder, ...unknown].map((row) => row.step);
}
