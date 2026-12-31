/**
 * Buy or make in the Craft Planner: which items are bought, what buying and making cost, and the bill to shop for.
 *
 * Prices are the ones the Missing Mats bill is totalled at, so both show the same coins. The two sides of an item are
 * the whole plan with it bought and with it made, and only what is still short is paid for: held, queued and incoming
 * parts cost nothing on either side. With a gold rate the player's time counts too. Without one, what the player can
 * gather is free, and what they cannot is worth its price.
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
/** Looks at every switch, at most: one can change how much of another is short */
const PASSES = 6;
const PRESSES = 3;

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
 * @returns {{total: number, unpriced: Array<string>, estimated: Array<string>, short: number}} Items by hrid: the unpriced are
 *   in none of the total, the estimated have no listing to go by;
 *   `short`: how many items are short
 */
export function buyTotal(rows) {
    const missing = rows.filter((row) => row.short > 0);
    const prices = missing.map((row) => [row, buyPrice(row.itemHrid)]);
    return {
        total: prices.reduce((sum, [row, { price }]) => sum + (price || 0) * row.short, 0),
        unpriced: prices.filter(([, { price }]) => price === null).map(([row]) => row.itemHrid),
        estimated: prices.filter(([, info]) => info.price && info.estimated).map(([row]) => row.itemHrid),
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

/** The items a plan is short of, raw ones and leaves first */
const shortItems = (plan) =>
    [...plan.buy, ...plan.gather, ...plan.other, ...plan.steps]
        .filter((row) => row.short > 0)
        .map((row) => row.itemHrid);

/**
 * What a plan still has to pay for: only short units count, so what is held, queued or on its way costs nothing.
 * @param {Object} state - From `readCraftPlanState`
 * @param {Object} plan
 * @param {number} rate - 0 leaves time out
 * @param {string} [except] - A bought item left out of the sum
 * @returns {Object} `coins` and `seconds`, and the units of the items they rest on, by hrid: `unpriced`, `estimated`,
 *   `untimed`, and `gathered` (gathered at no charge, with time left out)
 */
function planCost(state, plan, rate, except = null) {
    const cost = { coins: 0, seconds: 0 };
    for (const key of ['unpriced', 'estimated', 'untimed', 'gathered']) cost[key] = new Map();
    const pay = ({ itemHrid, short }, { price, estimated }) => {
        if (price === null) cost.unpriced.set(itemHrid, short);
        else cost.coins += price * short;
        if (price !== null && estimated) cost.estimated.set(itemHrid, short);
    };
    const spend = (row, timed) => {
        if (timed && row.seconds !== null) cost.seconds += row.seconds;
        else cost.untimed.set(row.itemHrid, row.short);
    };
    const short = (rows) => rows.filter((row) => row.short > 0);
    for (const row of short(plan.buy)) if (row.itemHrid !== except) pay(row, buyPrice(row.itemHrid));
    for (const row of short(plan.gather)) {
        // One the player cannot gather has to be bought, whatever its switch says
        if (row.level) {
            pay(row, buyPrice(row.itemHrid));
            continue;
        }
        spend(row, !row.levelUnknown);
        if (!rate) cost.gathered.set(row.itemHrid, row.short);
    }
    for (const row of short(plan.other)) {
        const coins = row.itemHrid === COIN ? 1 : wayToGet(state, row.itemHrid).shop;
        // Nothing makes, gathers or sells it for coins: its price is the only cost known
        pay(row, coins ? { price: coins } : buyPrice(row.itemHrid));
    }
    for (const step of plan.steps) {
        if (!(step.crafts > 0)) continue;
        if (step.level) cost.unpriced.set(step.itemHrid, step.short);
        spend(step, !step.level && !step.levelUnknown);
    }
    return cost;
}

const sameUnits = (a, b) => a.size === b.size && [...a].every(([itemHrid, units]) => b.get(itemHrid) === units);

/**
 * Judge one item by what the whole plan still has to pay with it bought and with it made, every other switch as it is.
 * @param {Object} state - From `readCraftPlanState`
 * @param {string} itemHrid
 * @param {Object} options
 * @param {number} options.rate - Coins an hour of the player's time costs; 0 leaves time out
 * @param {boolean} options.onBuy - Its side now, kept where the two cannot be compared
 * @param {{buy: Object, make: Object}} options.plans - The plan with it on each side
 * @returns {Object} `{side: 'buy'|'make', why, way, price, estimated, units, seconds, materials, roughMaterials,
 *   ungathered}`. `why`: `cheaper`, `tie`, `free` (gathered, with time left out), `level` (too low to make it), or for
 *   one left on its side `unpriced`, `estimated` or `unknown`
 */
function judge(state, itemHrid, { rate, onBuy, plans }) {
    const { price, estimated } = canSwitch(itemHrid) ? buyPrice(itemHrid) : { price: null, estimated: false };
    const way = wayToGet(state, itemHrid);
    const units = plans.buy.buy.find((row) => row.itemHrid === itemHrid)?.short || 0;
    const bought = planCost(state, plans.buy, rate, itemHrid);
    const made = planCost(state, plans.make, rate);
    const onlyDrops = way.kind === 'other' && !way.shop;
    const known = !way.level && !onlyDrops;
    const materials = known && sameUnits(bought.unpriced, made.unpriced) ? made.coins - bought.coins : null;
    const seconds = known && sameUnits(bought.untimed, made.untimed) ? made.seconds - bought.seconds : null;
    const roughMaterials = !sameUnits(bought.estimated, made.estimated);
    const total = materials === null || (rate && seconds === null) ? null : materials + ((seconds || 0) * rate) / 3600;

    let side = onBuy ? 'buy' : 'make';
    let why = 'cheaper';
    if (price === null) why = 'unpriced';
    else if (estimated) why = 'estimated';
    else if (way.level) [side, why] = ['buy', 'level'];
    else if (way.kind === 'gather' && !rate) [side, why] = ['make', 'free'];
    else if (total === null) why = 'unknown';
    else if (roughMaterials) why = 'estimated';
    else {
        const saved = total - price * units;
        // Sums of seconds and coins: closer than this is the same
        const same = Math.abs(saved) <= 1e-9 * Math.max(1, total);
        side = saved > 0 && !same ? 'buy' : 'make';
        if (same) why = 'tie';
    }
    const ungathered = way.kind === 'craft' && !sameUnits(bought.gathered, made.gathered);
    return { side, why, way, price, estimated, units, seconds, materials, roughMaterials, ungathered };
}

/** Both sides of one switch, given the plan with the switches as they are */
function plansOf(targets, state, sides, plan, itemHrid) {
    const other = new Set(sides);
    if (!other.delete(itemHrid)) other.add(itemHrid);
    const flipped = buildCraftPlan(targets, state, { buys: other });
    return sides.has(itemHrid) ? { buy: plan, make: flipped } : { buy: flipped, make: plan };
}

/**
 * Judge items of the plan on screen, each with every other switch as it is now.
 * @param {Array<Object>} targets
 * @param {Object} state - From `readCraftPlanState`
 * @param {Object} plan - The plan with the items on Buy now
 * @param {{rate: number, buys: Set<string>}} options
 * @returns {(itemHrid: string) => Object} See {@link judge}
 */
export function judgePlan(targets, state, plan, { rate, buys }) {
    return (itemHrid) =>
        withSharedActionContexts(() => {
            const plans = plansOf(targets, state, buys, plan, itemHrid);
            return judge(state, itemHrid, { rate, onBuy: buys.has(itemHrid), plans });
        });
}

/** Switches whose sides cannot be compared: they stay as they are */
const LEFT = new Set(['unpriced', 'estimated', 'unknown']);

/**
 * The cheapest sides, found from everything on Make: raw items first, so that a craft is judged with its parts on
 * their cheaper side, then again until no switch saves anything. Each switch lowers what the plan costs, so it ends.
 */
function settle(targets, state, all, { rate, buys }) {
    const sides = new Set();
    const reasons = new Map();
    let plan = all;
    for (let pass = 0; pass < PASSES; pass++) {
        let moved = false;
        for (const itemHrid of new Set([...shortItems(all), ...shortItems(plan)])) {
            if (!canSwitch(itemHrid) || !shortItems(plan).includes(itemHrid)) continue;
            const plans = plansOf(targets, state, sides, plan, itemHrid);
            const { side, why } = judge(state, itemHrid, { rate, onBuy: buys.has(itemHrid), plans });
            reasons.set(itemHrid, why);
            if ((side === 'buy') === sides.has(itemHrid)) continue;
            if (side === 'buy') sides.add(itemHrid);
            else sides.delete(itemHrid);
            plan = plans[side];
            moved = true;
        }
        if (!moved) break;
    }
    // Only what the plan still asks for: a part of something bought is off it, and keeps its own switch
    return { sides, reasons, asked: [...new Set(shortItems(plan))].filter(canSwitch) };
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
        const now = new Set(buys);
        let found;
        // An item left where it is weighs in what is made of it, so a switch changed here can matter to the next
        // press: that press is made here
        for (let press = 0; press < PRESSES; press++) {
            const settled = settle(targets, state, all, { rate, buys: now });
            found = settled;
            const changed = settled.asked.filter((itemHrid) => settled.sides.has(itemHrid) !== now.has(itemHrid));
            for (const itemHrid of changed) if (!now.delete(itemHrid)) now.add(itemHrid);
            if (!changed.length || ![...settled.reasons.values()].some((why) => LEFT.has(why))) break;
        }
        const result = { changes: [], buy: 0, make: 0, unpriced: 0, unknown: 0 };
        for (const itemHrid of found.asked) {
            const why = found.reasons.get(itemHrid);
            const on = found.sides.has(itemHrid) ? 'buy' : 'make';
            result[why === 'unpriced' ? why : LEFT.has(why) ? 'unknown' : on] += 1;
        }
        for (const itemHrid of new Set([...found.asked, ...shortItems(all)])) {
            if (now.has(itemHrid) !== buys.has(itemHrid)) result.changes.push([itemHrid, now.has(itemHrid)]);
        }
        return result;
    });
}
