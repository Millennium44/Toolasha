/**
 * Buy or make in the Craft Planner: which items are bought, what buying and making cost, and the bill to shop for.
 *
 * Prices are the ones the Missing Mats bill is totalled at, so both show the same coins. Making costs its inputs, each
 * on its own cheaper side, and with a gold rate also the player's time. Without one, an input is worth its market
 * price even where the player gathers it, as in the Crafting Plan.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { withSharedActionContexts } from '../../utils/action-context.js';
import { effectiveInventory } from '../../utils/inventory-reservations.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { calculateQueuedMaterialsForAction, unclaimedBoughtCount } from '../../utils/material-calculator.js';
import { testerShopCoinCost, testerShopEnabled } from '../../utils/tester-shop.js';
import { buildCraftPlan, wayToGet } from './craft-plan.js';
import { savedBuys, unenhancedHeld } from './craft-targets-store.js';

/** "Your gold rate (gold/hr)" */
export const GOLD_RATE_SETTING = 'actionPanel_craftingPlanGoldPerHour';
/** Names the shopping bill as this window's. It claims nothing: the plan would read its own bill as another plan's */
export const BILL_OWNER = 'craft-planner';
const COIN = '/items/coin';
/** A switch can change how much of an item is short, and so its cheaper side: looked at again at most this often */
const PASSES = 4;

/** @returns {number} 0 when none is set */
export const goldRate = () => Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0);

/** Whether an item can be switched between Buy and Make */
export const canSwitch = (itemHrid) =>
    itemHrid !== COIN && dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.isTradable === true;

/**
 * The items the plan buys. A choice saved for an item that cannot be bought now is kept, and not followed.
 * @param {Object|null} record - The saved targets
 * @returns {Set<string>} Empty for a character that cannot buy
 */
export const boughtItems = (record) => new Set(cannotBuy() ? [] : savedBuys(record).filter(canSwitch));

/**
 * What one costs to buy, as the Missing Mats bill prices it: a Tester shop's coins where that takes the bill, else the
 * buy side of the pricing mode.
 * @returns {{price: number|null, estimated: boolean}}
 */
export function buyPrice(itemHrid) {
    const coins = testerShopEnabled() ? testerShopCoinCost(itemHrid) : 0;
    if (coins > 0) return { price: coins, estimated: false };
    const { price, estimated } = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy', marketQuote: true });
    return { price: price > 0 ? price : null, estimated };
}

/**
 * What the short units of the bought items cost.
 * @param {Array<Object>} rows - `buy` rows of the plan
 * @returns {{total: number, unpriced: Array<string>, short: number}} Unpriced items by hrid, in none of the total;
 *   `short`: how many items are short
 */
export function buyTotal(rows) {
    const missing = rows.filter((row) => row.short > 0);
    const prices = missing.map((row) => [row, buyPrice(row.itemHrid).price]);
    return {
        total: prices.reduce((sum, [row, price]) => sum + (price || 0) * row.short, 0),
        unpriced: prices.filter(([, price]) => price === null).map(([row]) => row.itemHrid),
        short: missing.length,
    };
}

/**
 * The bought items still short, as lines for `openMaterialsList`. It takes what is held off each line itself, so a line
 * asks for what it will find there and the short units on top.
 * @param {Array<Object>} rows - `buy` rows of the plan
 * @returns {Array<Object>}
 */
export function billLines(rows) {
    const bag = unenhancedHeld(dataManager.getInventory() || []);
    const queue = config.getSetting('actions_missingMaterialsButton_ignoreQueue')
        ? new Map()
        : calculateQueuedMaterialsForAction(null);
    return rows
        .filter((row) => row.short > 0)
        .map(({ itemHrid, short }) => {
            const queued = Math.floor(queue.get(itemHrid) || 0);
            const queuedBy = queued > 0 ? queue.byAction?.(itemHrid) : null;
            const held = (bag.get(itemHrid) || 0) + unclaimedBoughtCount(itemHrid);
            const free = effectiveInventory(itemHrid, 0, {
                excludeOwner: BILL_OWNER,
                held,
                ...(queuedBy ? { queuedBy } : {}),
            });
            return {
                itemHrid,
                count: short + Math.max(0, free - queued),
                ...(queued > 0 ? { queued } : {}),
                ...(queuedBy ? { queuedBy } : {}),
            };
        });
}

/** Per item some plans are short of: the units, and the time to gather one. A later plan's units win */
function needsOf(...plans) {
    const needs = new Map();
    for (const plan of plans) {
        for (const row of [...plan.buy, ...plan.gather, ...plan.other, ...plan.steps]) {
            if (!(row.short > 0)) continue;
            const each = plan.gather.includes(row) && row.seconds ? row.seconds / row.short : null;
            needs.set(row.itemHrid, { short: row.short, each: each ?? needs.get(row.itemHrid)?.each ?? null });
        }
    }
    return needs;
}

/**
 * Judge items by what buying and making them cost.
 * @param {Object} state - From `readCraftPlanState`
 * @param {Object} options
 * @param {number} options.rate - Coins an hour of the player's time costs; 0 leaves time out
 * @param {Set<string>} options.buys - The items on Buy now, for those that cannot be compared
 * @param {Map<string, Object>} options.needs - From {@link needsOf}
 * @returns {(itemHrid: string) => Object} `{side: 'buy'|'make', why, way, price, units, seconds, materials}`. `why`:
 *   `cheaper`, `tie`, `free` (gathered, with time left out), `level` (too low to make it), or for one left on
 *   its side `unpriced` or `unknown`
 */
function judgeWith(state, { rate, buys, needs }) {
    const known = new Map();
    const open = new Set();

    /** What one costs on the side it ends up on; null when that is not known */
    const unitCost = (itemHrid, into) => {
        if (itemHrid === COIN) return 1;
        const { side, way, price, unit } = judge(itemHrid);
        if (side === 'buy') return price;
        // Nothing makes, gathers or sells it for coins: its price is the only cost known
        if (way.kind === 'other') return unit ?? price;
        if (way.kind === 'craft') return unit;
        if (!rate) return price;
        const seconds = way.level || way.levelUnknown ? null : way.seconds(into);
        return seconds === null ? null : (seconds * rate) / 3600;
    };
    const makeCost = (itemHrid, way, units) => {
        if (way.level) return { seconds: null, materials: null, total: null };
        if (way.kind === 'other') return { seconds: null, materials: null, total: way.shop && way.shop * units };
        let seconds;
        let materials = 0;
        if (way.kind === 'gather') {
            const each = needs.get(itemHrid)?.each ?? way.seconds();
            seconds = each === null ? null : each * units;
        } else {
            const crafts = Math.ceil(units / way.perCraft);
            seconds = way.seconds === null ? null : way.seconds * crafts;
            for (const [input, count] of way.inputs(crafts)) {
                const cost = unitCost(input, itemHrid);
                materials = cost === null || materials === null ? null : materials + cost * count;
            }
        }
        const timed = seconds !== null && !way.levelUnknown;
        let total = materials;
        if (rate) total = materials === null || !timed ? null : materials + (seconds * rate) / 3600;
        return { seconds, materials, total };
    };
    const judge = (itemHrid) => {
        if (known.has(itemHrid)) return known.get(itemHrid);
        const price = canSwitch(itemHrid) ? buyPrice(itemHrid).price : null;
        // An item needed to make itself is bought
        if (open.has(itemHrid)) return { side: 'buy', price };
        open.add(itemHrid);
        const way = wayToGet(state, itemHrid);
        const units = needs.get(itemHrid)?.short || way.perCraft || 1;
        const make = makeCost(itemHrid, way, units);
        let side = buys.has(itemHrid) ? 'buy' : 'make';
        let why = 'cheaper';
        if (price === null) why = 'unpriced';
        else if (way.level) [side, why] = ['buy', 'level'];
        else if (way.kind === 'gather' && !rate) [side, why] = ['make', 'free'];
        else if (make.total === null) why = 'unknown';
        else {
            side = price * units < make.total ? 'buy' : 'make';
            if (price * units === make.total) why = 'tie';
        }
        let unit = way.shop ?? null;
        if (way.kind === 'craft') {
            const whole = makeCost(itemHrid, way, way.perCraft).total;
            unit = whole === null ? null : whole / way.perCraft;
        }
        open.delete(itemHrid);
        const judged = { side, why, way, price, units, unit, seconds: make.seconds, materials: make.materials };
        known.set(itemHrid, judged);
        return judged;
    };
    return judge;
}

/**
 * Judge items of the plan on screen.
 * @param {Array<Object>} targets
 * @param {Object} state - From `readCraftPlanState`
 * @param {Object} plan - The plan with the items on Buy now
 * @param {{rate: number, buys: Set<string>}} options
 * @returns {(itemHrid: string) => Object} See {@link judgeWith}
 */
export function judgePlan(targets, state, plan, { rate, buys }) {
    // The time a bought item would take is only in a plan that makes everything
    const judge = judgeWith(state, { rate, buys, needs: needsOf(buildCraftPlan(targets, state), plan) });
    return (itemHrid) => withSharedActionContexts(() => judge(itemHrid));
}

/**
 * Put every item of the plan on its cheaper side.
 * @param {Array<Object>} targets
 * @param {Object} state - From `readCraftPlanState`
 * @param {{rate: number, buys: Set<string>}} options - The gold rate, 0 to leave time out, and the items on Buy now
 * @returns {{changes: Array<[string, boolean]>, buy: number, make: number, unpriced: number, unknown: number}} The
 *   switches to change, and how many items the plan is then short of on each side or left as they were
 */
export function cheapestSwitches(targets, state, { rate, buys }) {
    return withSharedActionContexts(() => {
        const all = buildCraftPlan(targets, state);
        const judged = (plan) => {
            const needs = needsOf(all, plan);
            const judge = judgeWith(state, { rate, buys, needs });
            const items = [...needs.keys()].filter(canSwitch);
            return { judge, sides: new Set(items.filter((itemHrid) => judge(itemHrid).side === 'buy')) };
        };
        const planOf = (sides) => buildCraftPlan(targets, state, { buys: sides });
        let { judge, sides } = judged(all);
        let plan = planOf(sides);
        for (let pass = 1; pass < PASSES; pass++) {
            const next = judged(plan);
            const settled = [...next.sides].join() === [...sides].join();
            ({ judge, sides } = next);
            if (settled) break;
            plan = planOf(sides);
        }
        const result = { changes: [], buy: 0, make: 0, unpriced: 0, unknown: 0 };
        // Only what the plan still asks for: a part of something bought is off it, and keeps its own switch
        for (const itemHrid of needsOf(plan).keys()) {
            if (!canSwitch(itemHrid)) continue;
            const { why } = judge(itemHrid);
            const on = sides.has(itemHrid);
            result[why === 'unpriced' || why === 'unknown' ? why : on ? 'buy' : 'make'] += 1;
            if (on !== buys.has(itemHrid)) result.changes.push([itemHrid, on]);
        }
        return result;
    });
}
