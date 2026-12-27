/**
 * The profit forecast an alchemy session starts with, taken from the calculator the alchemy panel uses.
 *
 * Shape and reading rules: `alchemy-promise-record.js`. The catalyst is the running action's own, never the panel's
 * slot, for the reason `alchemy-success-stamp.js` gives. The calculator is asked as the singleton it is (another
 * bundle owns it), and nothing here awaits or throws: a session has to open whatever happens to its forecast.
 */

import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import { getItemPrice } from '../../utils/market-data.js';
import { currentPricingMode, priceInputNow } from './alchemy-session-cost.js';
import { runningAlchemyAction } from './alchemy-running-action.js';
import { promisedPerAttempt, readPromise } from './alchemy-promise-record.js';

const COIN_ITEM_HRID = '/items/coin';
const ALCHEMY_ESSENCE_HRID = '/items/alchemy_essence';
const INVENTORY = '/item_locations/inventory';
const ENDED_LISTINGS = new Set(['/market_listing_status/cancelled', '/market_listing_status/expired']);

/** The panel's own option: follow the player's "leave the sell tax out" switch */
const PANEL_TAX_OPTIONS = Object.freeze({ honorExcludeSellTax: true });

/**
 * How long after the start the first completed action may still renew the forecast. A loadout's teas can arrive just
 * after the action that puts it on, and on a fresh page the market can.
 */
export const RENEW_WINDOW_MS = 60_000;

/**
 * @param {string|null} catalystHrid - The item in the action's catalyst slot
 * @returns {'none'|'typeSpecific'|'prime'} The calculator's name for it
 */
function catalystChoice(catalystHrid) {
    if (!(alchemyProfitCalculator.catalystSuccessBonus(catalystHrid) > 0)) return 'none';
    return catalystHrid === '/items/prime_catalyst' ? 'prime' : 'typeSpecific';
}

/**
 * How many of each item this character owns at +0: in the inventory, and in its own market listings.
 * @param {Iterable<string>} hrids
 * @param {Array<Object>} [inventory] - The rows to count; the live ones when omitted
 * @returns {Object<string, number>|null} Only the items it has any of; null when the inventory is not known
 */
export function ownedCounts(hrids, inventory = dataManager.characterItems) {
    if (!Array.isArray(inventory)) return null;
    const wanted = new Set(hrids);
    const owned = {};
    const add = (hrid, count) => {
        if (wanted.has(hrid) && count > 0) owned[hrid] = (owned[hrid] || 0) + count;
    };
    for (const row of inventory) {
        if (row?.itemLocationHrid === INVENTORY && !(row.enhancementLevel > 0)) add(row.itemHrid, Number(row.count));
    }
    for (const listing of dataManager.getMarketListings?.() || []) {
        if (!listing || listing.enhancementLevel > 0) continue;
        if (listing.isSell && !ENDED_LISTINGS.has(listing.status)) {
            add(listing.itemHrid, Number(listing.orderQuantity) - Number(listing.filledQuantity));
        }
        add(listing.itemHrid, Number(listing.unclaimedItemCount));
    }
    return owned;
}

/**
 * @param {string} kind
 * @param {string} inputItemHrid
 * @param {number} level
 * @param {string} choice - From {@link catalystChoice}
 * @returns {Object|null} The calculator's result for the setup the run is played with
 */
function calculate(kind, inputItemHrid, level, choice) {
    const calc = alchemyProfitCalculator;
    if (kind === 'transmute') {
        return calc.calculateTransmuteProfit(inputItemHrid, false, null, choice, null, 0, null, PANEL_TAX_OPTIONS);
    }
    const method = kind === 'coinify' ? 'calculateCoinifyProfit' : 'calculateDecomposeProfit';
    return calc[method](inputItemHrid, level, false, null, null, choice, null, PANEL_TAX_OPTIONS);
}

/**
 * Every output the action itself hands over, whether or not the calculator could price it.
 * @param {string} kind
 * @param {Object} itemDetails - The input item's game data
 * @param {string} inputItemHrid
 * @param {number} level
 * @returns {Array<string>} Output hrids, the input itself left out for a transmute
 */
function outputHrids(kind, itemDetails, inputItemHrid, level) {
    const detail = itemDetails?.alchemyDetail || {};
    if (kind === 'coinify') return [COIN_ITEM_HRID];
    if (kind === 'transmute') {
        return (detail.transmuteDropTable || []).map((drop) => drop.itemHrid).filter((hrid) => hrid !== inputItemHrid);
    }
    const hrids = (detail.decomposeItems || []).map((entry) => entry.itemHrid);
    return level > 0 ? [...hrids, '/items/enhancing_essence'] : hrids;
}

/**
 * The bonus drops the panel adds on top (essences and crates), which no session records.
 * @param {Object} drop - One of the calculator's `dropRevenues`
 * @returns {boolean}
 */
function isBonusDrop(drop) {
    return Boolean(drop.isRare || (drop.isEssence && drop.itemHrid === ALCHEMY_ESSENCE_HRID));
}

/**
 * The forecast to save on a session that is starting now.
 *
 * @param {'transmute'|'decompose'|'coinify'} kind
 * @param {string} inputItemHrid
 * @param {Object} options
 * @param {number} [options.enhancementLevel] - Of the item put in
 * @param {string|null} [options.catalystHrid] - In the running action's slot
 * @param {number} [options.now]
 * @param {Array<Object>|null} [options.inventory] - The rows as they were before the run's first message, or null
 *   when it started from a message, so what was already owned is not known
 * @returns {Object} `session.promise`: figures, or `{none}` with the reason there are none
 */
export function promiseStamp(
    kind,
    inputItemHrid,
    { enhancementLevel = 0, catalystHrid = null, now = Date.now(), inventory = null } = {}
) {
    let held = null;
    // What was owned is kept even without figures: the first message may still renew them, and cannot read it
    const without = (none, items = []) => ({ at: now, none, items, ...(held ? { held } : {}) });
    try {
        // The session record holds no level for a transmute and prices its input at +0, so the two would not compare
        if (kind === 'transmute' && enhancementLevel > 0) return without('enhanced');

        const itemDetails = dataManager.getItemDetails(inputItemHrid);
        const expected = outputHrids(kind, itemDetails, inputItemHrid, enhancementLevel);
        held = inventory ? ownedCounts(expected, inventory) : null;
        const choice = catalystChoice(catalystHrid);
        const result = calculate(kind, inputItemHrid, enhancementLevel, choice);
        if (!result) {
            const buy = { context: 'profit', side: 'buy' };
            const unpriced = [];
            if (getItemPrice(inputItemHrid, { ...buy, enhancementLevel }) === null) unpriced.push(inputItemHrid);
            if (choice !== 'none' && getItemPrice(catalystHrid, buy) === null) unpriced.push(catalystHrid);
            return unpriced.length > 0 ? without('unpriced', unpriced) : without('unavailable');
        }

        const drops = (result.dropRevenues || []).filter((drop) => !isBonusDrop(drop) && !drop.isSelfReturn);
        const priced = new Set(drops.map((drop) => drop.itemHrid));
        const unpriced = [...new Set(expected.filter((hrid) => !priced.has(hrid)))];
        if (unpriced.length > 0) return without('unpriced', unpriced);
        // The transmute tracker records no coins, and the decompose tracker reads its successes from the other outputs,
        // so coins forecast here could only ever read as bad luck
        if (priced.has(COIN_ITEM_HRID) && (kind === 'transmute' || (kind === 'decompose' && priced.size === 1))) {
            return without('unavailable');
        }

        const { successRate } = result;
        const outputs = {};
        for (const drop of drops) {
            const chance = successRate * drop.dropRate;
            const per = chance * drop.count;
            const net = per > 0 ? drop.revenuePerAttempt / per : 0;
            // A table can list one item twice; the session counts it once
            const entry = (outputs[drop.itemHrid] ||= { price: drop.price, net, per: 0, chance: 0 });
            entry.per += per;
            entry.chance += chance;
        }

        const bulk = itemDetails?.alchemyDetail?.bulkMultiplier || 1;
        const returned = (result.dropRevenues || [])
            .filter((drop) => drop.isSelfReturn)
            .reduce((sum, drop) => sum + successRate * drop.dropRate * drop.count, 0);
        const inputPrice = result.requirementCosts[0].price;
        // The history can cost an input by another rule (a refined item by its refinement); kept apart from a
        // price that moved
        const book = priceInputNow(inputItemHrid, kind === 'transmute' ? undefined : enhancementLevel);
        const catalystUnits = choice === 'none' ? 0 : successRate * (1 - (result.conservation || 0));

        const promise = {
            at: now,
            mode: result.pricingMode ?? null,
            buyMode: currentPricingMode(),
            rate: successRate,
            inputPrice,
            inputUnits: Math.max(0, bulk - returned),
            inputBook: book.basis === null || book.unpriced ? inputPrice : book.price,
            catalystHrid: choice === 'none' ? null : catalystHrid,
            catalystPrice: choice === 'none' ? 0 : result.catalystPrice,
            catalystUnits,
            coinFee: result.requirementCosts.find((cost) => cost.itemHrid === COIN_ITEM_HRID)?.costPerAction ?? 0,
            outputs,
            attemptsPerHour: result.actionsPerHour,
        };
        const bonusUnpriced = (result.unpricedOutputs || []).some((hrid) => !priced.has(hrid));
        if (!bonusUnpriced && !result.hasMissingPrices) {
            promise.panelPerHour = result.profitPerHour;
            promise.teaPerHour = result.totalTeaCostPerHour || 0;
            promise.bonusPerHour = (result.dropRevenues || [])
                .filter(isBonusDrop)
                .reduce((sum, drop) => sum + (drop.revenuePerHour || 0), 0);
        }
        if (result.excludeSellTax) promise.noTax = true;
        if (result.estimatedOutputs?.length || result.assumedCapes?.length) promise.estimated = true;
        if (held) promise.held = held;

        // The parts must be the calculator's own figure, or they would split a promise nobody made
        const gap = Math.abs(promisedPerAttempt(promise) - result.netProfitPerAttempt);
        const scale = Math.abs(result.incomePerAttempt) + Math.abs(result.costPerAttempt);
        if (!readPromise({ promise }) || !(gap <= 0.01 + scale * 1e-9)) return without('unavailable');
        return promise;
    } catch (error) {
        console.error('[AlchemyPromise] Could not save the forecast:', error);
        return without('unavailable');
    }
}

/**
 * Whether the attempts of the message being read ran with the catalyst already used up: the slot can go on naming
 * one there is none left of. None now is not enough, since the last one may have gone on the last of them; there has
 * to have been none after the message before, too, which the session's resume point still holds.
 * @param {Object} session
 * @param {string|null} catalystHrid
 * @returns {boolean}
 */
function ranWithoutCatalyst(session, catalystHrid) {
    const point = session.resumePoint;
    const stock = dataManager.characterItems;
    if (!catalystHrid || !point?.hrids?.includes(catalystHrid) || !Array.isArray(stock)) return false;
    const has = (row) => row?.itemHrid === catalystHrid && Number(row.count) > 0;
    return !(point.stacks || []).some(has) && !stock.some(has);
}

/**
 * Before a message's attempts are counted: renew a forecast nothing has been played under yet, and note what has
 * moved under one that has.
 *
 * The renewed forecast keeps what was owned at the start, which only the queue could tell. The notes are flags, not
 * new figures: a success chance changed by a tea or a level is not bad luck, and a pricing mode switched over is not
 * the market moving.
 *
 * @param {'transmute'|'decompose'|'coinify'} kind
 * @param {Object} session - The active session, changed in place
 * @param {string|null} catalystHrid - In the slot of the action the message reports
 * @param {number} [now]
 * @returns {void}
 */
export function followPromise(kind, session, catalystHrid, now = Date.now()) {
    if (!session?.promise) return;
    try {
        const enhancementLevel = session.enhancementLevel || 0;
        if (session.totalAttempts === 0 && session.promise.none !== 'enhanced') {
            if (now - session.startTime > RENEW_WINDOW_MS) return;
            const renewed = promiseStamp(kind, session.inputItemHrid, { enhancementLevel, catalystHrid, now });
            if (renewed.none) return;
            if (session.promise.held) renewed.held = session.promise.held;
            session.promise = renewed;
            return;
        }

        const promise = readPromise(session);
        if (!promise) return;
        const drift = {};
        const mode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');
        if (!promise.drift?.mode && promise.mode && mode && mode !== promise.mode) drift.mode = true;
        // Once the run has left the queue, the calculator describes the gear the next start would put on instead
        const running = runningAlchemyAction(dataManager.getCurrentActions() || [], `/actions/alchemy/${kind}`);
        if (!promise.drift?.rate && running) {
            const rate = alchemyProfitCalculator.calculateAlchemyMetrics(
                kind,
                session.inputItemHrid,
                false,
                null,
                catalystChoice(promise.catalystHrid)
            )?.successRate;
            const ranOut = ranWithoutCatalyst(session, promise.catalystHrid);
            if (ranOut || (Number.isFinite(rate) && Math.abs(rate - promise.rate) > 1e-6)) drift.rate = true;
        }
        if (drift.mode || drift.rate) session.promise = { ...promise, drift: { ...promise.drift, ...drift } };
    } catch (error) {
        console.error('[AlchemyPromise] Could not follow the forecast:', error);
    }
}

export default { promiseStamp, followPromise, ownedCounts, RENEW_WINDOW_MS };
