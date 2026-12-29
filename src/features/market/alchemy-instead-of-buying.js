/**
 * "Instead of buying" — the cheapest alchemy route to an item you are about to buy.
 *
 * On the tooltip of an item T (a Goblin Essence before an enhancing session),
 * every item S whose decompose outputs or transmute drop table include T is a
 * way to get T without buying it: buy S at its ask, run the action, keep T and
 * sell (or keep) everything else. Alchemy Essence, which no item yields as a base
 * output but every alchemy action can drop, takes its
 * sources from those bonus drops: ranked on prices alone, and only the best
 * {@link BONUS_SOURCE_LIMIT} costed in full. The arithmetic per unit of T is
 * `alchemySourceUnitCost` in `utils/self-use-alchemy.js`; this module finds the
 * sources, picks each one's best catalyst/tea setup, prices them and compares
 * the result with T's ask.
 *
 * Prices follow the player's profit pricing (their Buy and Sell settings, patient ticks included):
 * S, T, catalysts and teas at the buy side; other outputs at the sell side after the character's
 * tax, or at the buy side, untaxed, when kept for self-use. A value-map estimate is no price anyone
 * can trade at, so an estimated S or T, or a setup that needs an estimated catalyst or tea,
 * is left out — the same rule the marketplace's decompose-chain sort follows.
 *
 * With a gold rate set, the alchemy time is charged at that rate: the line then
 * appears only when the route still beats buying after paying for your time.
 *
 * A route is only as fast as its source can be had ({@link sourceSupply}): the hourly figures are
 * cut to that, and a source that hardly trades ranks below the routes that can be supplied. That is
 * applied when a cached result is read, so a volume measured later, or a changed stock, shows on the
 * next lookup.
 *
 * Results are cached per target for one price snapshot (market fetch, price-update
 * notification or value-map push, character, keep list, gold rate, five-minute bucket), so a
 * repeat hover reads a map. The per-source calculator runs (about 2 ms each) are shared across
 * targets and kept across a price change that leaves the prices they ran on alone. A target
 * with more than a few sources still to run is worked out off the hover, in slices that yield
 * to the page, and the tooltip fills its line in when that is done.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import alchemyProfitCalculator from './alchemy-profit-calculator.js';
import { isKeptForSelfUse, keptSignature } from './self-use-wanted.js';
import { getItemPriceInfo, getPricingMode } from '../../utils/market-data.js';
import { treasureTracker } from '../../utils/bundle-bridge.js';
import { cachedItemVolume, liquidityCapEnabled } from '../../utils/liquidity-cap.js';
import { HELD_STOCK_HOURS, heldCoversBuy } from '../../utils/held-stock.js';
import { effectiveInventory } from '../../utils/inventory-reservations.js';
import { formatKMB } from '../../utils/formatters.js';
import { absorbablePerHour } from '../planner/market-liquidity.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { getDrinkConcentration } from '../../utils/tea-parser.js';
import { SKILLING_SPECIAL_STATS, talismanStat } from '../../utils/talisman-bonuses.js';
import {
    calculateActionsPerHour,
    calculatePriceAfterTax,
    calculateTeaCostsPerHour,
} from '../../utils/profit-helpers.js';
import { MIN_BUYER_PERCENT } from '../../utils/profit-constants.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import { COINIFY_BASE_SUCCESS_RATE, COINIFY_COINS_PER_SELL_PRICE } from '../../utils/ironcow-valuation.js';
import {
    alchemyRunBasis,
    alchemySourceUnitCost,
    bestSelfUseCandidate,
    selfUseDecompose,
    selfUseTransmuteHeld,
    untaxedContainerValue,
} from '../../utils/self-use-alchemy.js';

/** The setting that draws the lines */
export const INSTEAD_SETTING = 'itemTooltip_alchemyInsteadOfBuying';
/** The setting that draws the "Instead of selling" lines */
export const SELLING_SETTING = 'itemTooltip_alchemyInsteadOfSelling';
/** Your gold per hour; 0 leaves alchemy time free */
export const GOLD_RATE_SETTING = 'actionPanel_craftingPlanGoldPerHour';

/** Most alternatives shown; the selling lines keep one unbacked route on top when the backed ones fill it */
export const MAX_ALTERNATIVES = 2;

/** How long a cached figure lives even without a price refresh (gear and skills move) */
const CACHE_BUCKET_MS = 5 * 60 * 1000;

let sourceIndex = null;
let sourceIndexOf = null;

/**
 * Every alchemy source of every item, from the client's item details: which
 * items decompose into it, and which transmute into it (a self-return aside).
 * Built once per item-detail map.
 * @param {Object} itemDetailMap
 * @returns {Map<string, Array<{sourceHrid: string, actionType: 'decompose'|'transmute'}>>}
 */
export function buildSourceIndex(itemDetailMap) {
    const index = new Map();
    const add = (targetHrid, sourceHrid, actionType) => {
        if (!targetHrid || targetHrid === sourceHrid) return;
        const list = index.get(targetHrid) || [];
        if (!list.some((s) => s.sourceHrid === sourceHrid && s.actionType === actionType)) {
            list.push({ sourceHrid, actionType });
        }
        index.set(targetHrid, list);
    };
    for (const [sourceHrid, details] of Object.entries(itemDetailMap || {})) {
        const alchemy = details?.alchemyDetail;
        if (!alchemy) continue;
        for (const output of alchemy.decomposeItems || []) add(output?.itemHrid, sourceHrid, 'decompose');
        for (const drop of alchemy.transmuteDropTable || []) add(drop?.itemHrid, sourceHrid, 'transmute');
    }
    return index;
}

/**
 * The alchemy sources of one item, from the cached index.
 * @param {string} targetHrid
 * @returns {Array<{sourceHrid: string, actionType: 'decompose'|'transmute'}>}
 */
export function sourcesOf(targetHrid) {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    if (!itemDetailMap) return [];
    if (sourceIndex === null || sourceIndexOf !== itemDetailMap) {
        sourceIndex = buildSourceIndex(itemDetailMap);
        sourceIndexOf = itemDetailMap;
    }
    return sourceIndex.get(targetHrid) || [];
}

/** The essence every alchemy action can drop */
export const ALCHEMY_ESSENCE_HRID = '/items/alchemy_essence';

/**
 * Most bonus-drop sources run through the calculator for one target. Every alchemy action
 * can drop Alchemy Essence, so its sources are ranked on prices alone
 * ({@link bonusRankCost}) and only this many of the cheapest are costed in full.
 */
export const BONUS_SOURCE_LIMIT = 10;

/** Decompose's base success rate, as the calculator has it; a transmute's is the item's own */
const DECOMPOSE_BASE_SUCCESS = 0.6;

let bonusIndex = null;
let bonusIndexOf = null;

/**
 * The alchemy-wide bonus drops one source item rolls on every action, at their base rates
 * (before the character's essence and rare find), as the calculator works them out: Alchemy
 * Essence at (100 + level) / 1800, and an Artisan's Crate sized by the item's level.
 * @param {Object} details - The source item's details
 * @returns {Array<{itemHrid: string, perAction: number}>}
 */
export function bonusDropsOf(details) {
    const level = details?.itemLevel || 0;
    let crate;
    if (level < 35) crate = { itemHrid: '/items/small_artisans_crate', perAction: (100 + level) / 144000 };
    else if (level < 70) crate = { itemHrid: '/items/medium_artisans_crate', perAction: (65 + level) / 216000 };
    else crate = { itemHrid: '/items/large_artisans_crate', perAction: (30 + level) / 288000 };
    return [{ itemHrid: ALCHEMY_ESSENCE_HRID, perAction: (100 + level) / 1800 }, crate];
}

/**
 * Every source of the bonus drop that can be bought (Alchemy Essence): each item that can be decomposed, transmuted or
 * coinified, under the bonus drops its actions roll.
 * @param {Object} itemDetailMap
 * @returns {Map<string, Array<{sourceHrid: string, actionType: 'decompose'|'transmute'|'coinify'}>>}
 */
export function buildBonusSourceIndex(itemDetailMap) {
    const index = new Map();
    for (const [sourceHrid, details] of Object.entries(itemDetailMap || {})) {
        const alchemy = details?.alchemyDetail;
        if (!alchemy) continue;
        const actionTypes = [];
        if (alchemy.decomposeItems?.length) actionTypes.push('decompose');
        if (alchemy.transmuteDropTable?.length) actionTypes.push('transmute');
        // Coinify rolls the same bonus drops; the calculator runs it only for these
        if (alchemy.isCoinifiable === true) actionTypes.push('coinify');
        if (actionTypes.length === 0) continue;
        for (const { itemHrid } of bonusDropsOf(details)) {
            // Only what can be bought has an "instead of buying": the Artisan's Crates are
            // openable loot that is never listed, so they are no target
            if (itemHrid !== ALCHEMY_ESSENCE_HRID || itemHrid === sourceHrid) continue;
            const list = index.get(itemHrid) || [];
            for (const actionType of actionTypes) list.push({ sourceHrid, actionType });
            index.set(itemHrid, list);
        }
    }
    return index;
}

/**
 * Every item whose actions roll one bonus drop, from the cached index. Unranked and
 * unbounded: {@link bonusRankCost} narrows it.
 * @param {string} targetHrid
 * @returns {Array<{sourceHrid: string, actionType: 'decompose'|'transmute'|'coinify'}>}
 */
export function bonusSourcesOf(targetHrid) {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    if (!itemDetailMap) return [];
    if (bonusIndex === null || bonusIndexOf !== itemDetailMap) {
        bonusIndex = buildBonusSourceIndex(itemDetailMap);
        bonusIndexOf = itemDetailMap;
    }
    return bonusIndex.get(targetHrid) || [];
}

/**
 * The base success rate of one kind of alchemy on one item, as the calculator has it.
 * @param {string} actionType
 * @param {Object} alchemy - The item's alchemyDetail
 * @returns {number}
 */
function baseSuccessOf(actionType, alchemy) {
    if (actionType === 'coinify') return COINIFY_BASE_SUCCESS_RATE;
    if (actionType === 'decompose') return DECOMPOSE_BASE_SUCCESS;
    return alchemy.transmuteSuccessRate || 0;
}

/**
 * A cheap estimate of what one unit of a bonus drop costs from one source, for ranking only:
 * the source at its ask plus the coin fee, less its base outputs sold at the bid after tax
 * (a coinify's coins at face value), over the drop's base rate. The outputs are credited at
 * the success rate, and a catalyst is charged at that rate too: with `deps.rateChoices` the
 * best of the success rates it offers (the character's level penalty, tea and each catalyst
 * they could buy), otherwise the flat base rate with no catalyst. No keep list or find bonus —
 * the calculator run that follows for the best few prices all of those.
 * @param {string} targetHrid - The bonus drop
 * @param {{sourceHrid: string, actionType: string}} source
 * @param {Object} deps
 * @param {(hrid: string) => Object|null} deps.getItemDetails
 * @param {(hrid: string) => number|null} deps.askOf
 * @param {(hrid: string) => number|null} deps.sellOf
 * @param {(actionType: string, details: Object, baseRate: number) => Array<{rate: number, catalystPrice: number, teaPerAction?: number}>} [deps.rateChoices]
 *   The success rate each catalyst/tea choice gives, what that catalyst costs per success, and what
 *   the tea costs per action (every action drinks, whether or not it succeeds)
 * @returns {number|null} Null when the source has no ask or never drops the target
 */
export function bonusRankCost(targetHrid, { sourceHrid, actionType }, { getItemDetails, askOf, sellOf, rateChoices }) {
    const details = getItemDetails(sourceHrid);
    const alchemy = details?.alchemyDetail;
    const ask = askOf(sourceHrid);
    if (!alchemy || ask === null) return null;
    const perAction = bonusDropsOf(details).find((drop) => drop.itemHrid === targetHrid)?.perAction ?? 0;
    if (!(perAction > 0)) return null;
    const bulk = alchemy.bulkMultiplier || 1;
    // What one success credits; the rate scales it
    let creditPerSuccess = 0;
    if (actionType === 'coinify') {
        creditPerSuccess = (details.sellPrice || 0) * bulk * COINIFY_COINS_PER_SELL_PRICE;
    } else if (actionType === 'decompose') {
        for (const output of alchemy.decomposeItems || []) {
            const unit = output?.itemHrid === COIN_HRID ? 1 : (sellOf(output?.itemHrid) ?? 0);
            creditPerSuccess += (Number(output?.count) || 0) * bulk * unit;
        }
    } else {
        for (const drop of alchemy.transmuteDropTable || []) {
            const units =
                ((Number(drop?.minCount) + Number(drop?.maxCount)) / 2) * bulk * (Number(drop?.dropRate) || 0);
            creditPerSuccess += units * (drop?.itemHrid === sourceHrid ? ask : (sellOf(drop?.itemHrid) ?? 0));
        }
    }
    const baseRate = baseSuccessOf(actionType, alchemy);
    const choices = rateChoices?.(actionType, details, baseRate) ?? [{ rate: baseRate, catalystPrice: 0 }];
    const fixed = ask * bulk + getAlchemyCoinCost(details, actionType);
    let best = Infinity;
    for (const { rate, catalystPrice, teaPerAction = 0 } of choices) {
        best = Math.min(best, fixed + teaPerAction - rate * (creditPerSuccess - catalystPrice));
    }
    return best / perAction;
}

/**
 * Cost one source of a target on its best catalyst/tea setup: the setup with the lowest cost per
 * target unit once its time is charged at the gold rate. The one costing both the tooltip's
 * "Instead of buying" lines and the Best Items Lookup run.
 * @param {string} targetHrid
 * @param {{sourceHrid: string, actionType: string}} source
 * @param {Object} deps - `getItemDetails`, `askOf` (the source's real buy price), `candidatesOf`, the
 *   output pricing {@link alchemySourceUnitCost} reads (`priceOf`, `sellOf`, `isWanted`, `isIgnored`, `retransmuteOf`,
 *   `containerValue`, `sellContainerValue`), `goldPerHour`, and optionally `inputPriceOf` to price the
 *   source some other way than `askOf`
 * @returns {{pick: Object, evaluation: Object, inputPrice: number, timeCostPerUnit: number,
 *   effectiveCost: number}|null} Null when the source has no real price, no details or no setup that yields
 */
export function costSource(targetHrid, { sourceHrid, actionType }, deps) {
    const { getItemDetails, askOf, candidatesOf } = deps;
    const goldPerHour = Math.max(0, Number(deps.goldPerHour) || 0);
    const inputPrice = typeof deps.inputPriceOf === 'function' ? deps.inputPriceOf(sourceHrid) : askOf(sourceHrid);
    if (inputPrice === null || inputPrice === undefined) return null;
    const details = getItemDetails(sourceHrid);
    if (!details) return null;
    const timeCost = (evaluation) => (evaluation.secondsPerUnit / 3600) * goldPerHour;
    const pricing = {
        priceOf: deps.priceOf ?? askOf,
        containerValue: deps.containerValue,
        isWanted: deps.isWanted,
        sellOf: deps.sellOf,
        sellContainerValue: deps.sellContainerValue,
        isIgnored: deps.isIgnored,
        retransmuteOf: deps.retransmuteOf,
    };
    const pick = bestSelfUseCandidate(
        candidatesOf(actionType, sourceHrid),
        (result) => {
            const evaluation = alchemySourceUnitCost(result, details, {
                ...pricing,
                actionType,
                targetHrid,
                inputPrice,
            });
            if (!evaluation) return null;
            return { ...evaluation, score: -(evaluation.costPerUnit + timeCost(evaluation)) };
        },
        'score',
        // Missing credits make each cost an upper bound, so the lowest partial one is the pick
        { rankPartial: true }
    );
    const evaluation = pick?.evaluation;
    if (!evaluation) return null;
    const timeCostPerUnit = timeCost(evaluation);
    return { pick, evaluation, inputPrice, timeCostPerUnit, effectiveCost: evaluation.costPerUnit + timeCostPerUnit };
}

/**
 * Source copies an hour of one setup uses up: its actions times the copies each takes, less the
 * copies a transmute returns (the net the Lookup's GET IT charges too).
 * @param {Object} result - The calculator setup
 * @param {Object} evaluation - From `alchemySourceUnitCost`
 * @returns {number|null} Null when the setup's pace cannot be read
 */
function sourceUseOf(result, evaluation) {
    const basis = alchemyRunBasis(result);
    if (!basis) return null;
    const returned = (evaluation.lines || [])
        .filter((line) => line.role === 'self')
        .reduce((sum, line) => sum + line.units, 0);
    return basis.actionsPerHour * Math.max(0, basis.bulk - returned);
}

/** A source the market and your stock supply fewer than this many of an hour is one that is rarely sold */
const RARE_SOURCE_PER_HOUR = 1;

/** How old a market file may be and still say what traded in its last hour */
const HOUR_VOLUME_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** Per market file: whether it carries traded volumes at all */
const filesWithVolume = new WeakMap();

/**
 * How many copies of an item at one level traded in the market file's last hour (`v`). The file leaves `v`
 * out for an item nobody traded, so a missing `v` is zero only in a file that carries volumes.
 * @param {string} itemHrid
 * @returns {number|null} Null when the file does not say: none loaded, stale, or no volumes in it
 */
function hourVolume(itemHrid, level = 0) {
    const data = marketAPI?.marketData;
    if (!data || !(Date.now() - marketAPI.lastFetchTimestamp <= HOUR_VOLUME_MAX_AGE_MS)) return null;
    const entry = data[itemHrid]?.[level];
    if (!entry) return null;
    if (entry.v >= 0) return entry.v;
    if (!filesWithVolume.has(data)) {
        filesWithVolume.set(
            data,
            Object.values(data).some((levels) => Object.values(levels || {}).some((level) => level?.v > 0))
        );
    }
    return filesWithVolume.get(data) ? 0 : null;
}

/**
 * A daily volume in words, for a hover.
 * @param {number} perDay
 * @returns {string}
 */
function perDayText(perDay) {
    if (!(perDay > 0)) return 'none';
    return perDay < 10 ? `about ${Math.round(perDay * 10) / 10}` : `about ${formatKMB(Math.round(perDay))}`;
}

/**
 * How far the supply of a source holds a route back, under the display cap's buying rule (the share
 * of the trade you can take, plus your unclaimed copies spread over a day of running). The
 * measured daily volume where one is already cached, otherwise the market file's last hour; nothing
 * is ever looked up.
 * @param {string} itemHrid - The source
 * @param {number} unitsPerHour - Copies an hour of the route uses up
 * @param {number} [held] - Copies held; the unclaimed stock at this level when absent
 * @param {number} [level=0] - The source's enhancement level, which has a book of its own
 * @returns {{pace: number, rare: boolean, label: string, detail: string}|null} Null when nothing holds
 *   it back or nothing is known: the cap is off (or an Iron Cow), the market keeps up, the stock covers
 *   a day, or no volume is known
 */
export function sourceSupply(itemHrid, unitsPerHour, held, level = 0) {
    try {
        if (!(unitsPerHour > 0) || !liquidityCapEnabled()) return null;
        const owned = held === undefined ? effectiveInventory(itemHrid, level) : Math.max(0, Number(held) || 0);
        if (heldCoversBuy({ unitsPerHour, held: owned })) return null;
        let volume = cachedItemVolume(itemHrid, level);
        let lastHour = null;
        if (!volume?.known) {
            lastHour = hourVolume(itemHrid, level);
            if (lastHour === null) return null;
            volume = { unitsPerDay: lastHour * 24, known: true };
        }
        const supplied = absorbablePerHour(volume) + owned / HELD_STOCK_HOURS;
        const pace = supplied / unitsPerHour;
        if (!(pace < 1)) return null;
        const rare = supplied < RARE_SOURCE_PER_HOUR;
        let label = 'buy-capped';
        if (rare && lastHour === null) label = 'rarely sold';
        else if (rare) label = lastHour > 0 ? 'few sold last hour' : 'none sold last hour';
        const traded =
            lastHour === null
                ? `${perDayText(volume.unitsPerDay)} traded a day`
                : `${lastHour > 0 ? formatKMB(lastHour) : 'none'} traded in the last hour`;
        const stock = owned > 0 ? `, your ${formatKMB(owned)} held counted over a day` : '';
        const name = dataManager.getItemDetails(itemHrid)?.name || itemHrid.split('/').pop();
        const detail = `limited by buying: ${name} ${traded}, this uses ${formatKMB(Math.round(unitsPerHour))} an hour${stock}`;
        return { pace, rare, label, detail, ...(lastHour === null ? {} : { lastHour: true }) };
    } catch (error) {
        console.error('[AlchemyInstead] Reading the supply failed for', itemHrid, error);
        return null;
    }
}

/**
 * A cached result as it reads now: each route that saves marked with its {@link sourceSupply}, the
 * rarely sold ones after those that can be supplied, then cut to {@link MAX_ALTERNATIVES}.
 * @param {Object} found - A cached result
 * @returns {Object} `found` itself when supply changes nothing shown
 */
function withSupply(found) {
    const all = found.allAlternatives ?? found.alternatives;
    const marked = all.map((alt) => {
        const supply = sourceSupply(alt.sourceHrid, alt.sourceUnitsPerHour);
        return supply ? { ...alt, supply } : alt;
    });
    // A stable sort: within each group the cheapest stays first
    marked.sort((a, b) => Number(Boolean(a.supply?.rare)) - Number(Boolean(b.supply?.rare)));
    const shown = marked.slice(0, MAX_ALTERNATIVES);
    const same = shown.length === found.alternatives.length && shown.every((alt, i) => alt === found.alternatives[i]);
    return same ? found : { ...found, alternatives: shown };
}

/**
 * Find the alchemy routes to one item that beat buying it.
 *
 * Pure apart from what `deps` reaches; every price and calculator result comes
 * through it, so the arithmetic can be driven without a market.
 *
 * @param {string} targetHrid
 * @param {Object} deps
 * @param {Array<{sourceHrid: string, actionType: string}>} deps.sources - Items that yield the target
 * @param {(hrid: string) => Object|null} deps.getItemDetails
 * @param {(hrid: string) => number|null} deps.askOf - A real ask, null when unpriced or estimated
 * @param {(hrid: string) => number|null} deps.sellOf - A real bid after tax, null when unpriced or estimated
 * @param {(actionType: string, hrid: string) => Array<Object>} deps.candidatesOf - Calculator results, one
 *   per buyable catalyst/tea setup
 * @param {(hrid: string) => boolean} [deps.isWanted] - The keep list; absent, nothing is kept
 * @param {Function} [deps.containerValue] - A kept crate's opened value at the ask
 * @param {Function} [deps.sellContainerValue] - An unwanted crate's opened value, contents sold after tax
 * @param {number} [deps.goldPerHour=0] - The player's gold rate; 0 leaves time free
 * @param {boolean} [deps.truncated=false] - The source list was cut to the best-ranked few; a miss then
 *   never sets `noCheaperRoute`
 * @param {number} [deps.limit=MAX_ALTERNATIVES]
 * @returns {{targetAsk: number|null, alternatives: Array<Object>, noCheaperRoute: boolean}}
 *   Alternatives cheapest first, each `{sourceHrid, actionType, costPerUnit, timeCostPerUnit, effectiveCost, saving,
 *   savingPerHour, sellingPerUnit, secondsPerUnit, sourceUnitsPerHour, partlyUnpriced, kept, result}`; empty when buying is
 *   cheapest. `sellingPerUnit` is what making the target and selling it (bid after tax) nets per unit
 *   after the same cost and time, null without a real bid. `noCheaperRoute` is true
 *   only when sources were costed and none beat the ask, with no costing left uncertain by an unpriced
 *   output; false when nothing could be costed, there is no real ask, or there are no sources.
 */
export function findAlchemyAlternatives(targetHrid, deps) {
    const { sources, askOf, sellOf, isWanted, containerValue, sellContainerValue } = deps;
    const goldPerHour = Math.max(0, Number(deps.goldPerHour) || 0);
    const limit = deps.limit ?? MAX_ALTERNATIVES;
    // The source list was cut to its best few, so a miss among them proves nothing
    const truncated = Boolean(deps.truncated);
    const targetAsk = askOf(targetHrid);
    if (targetAsk === null || !(targetAsk > 0)) return { targetAsk: null, alternatives: [], noCheaperRoute: false };
    // The bid after tax of the target itself: what selling it instead of using it pays
    const targetSell = typeof sellOf === 'function' ? sellOf(targetHrid) : null;

    // Without a keep list nothing is kept: every other output is sold
    const pricing = {
        priceOf: askOf,
        containerValue,
        isWanted: typeof isWanted === 'function' ? isWanted : () => false,
        sellOf,
        sellContainerValue,
    };
    const alternatives = [];
    // Sources whose cost came out, and whether a miss among them could still be a win
    let costed = 0;
    let uncertain = false;
    for (const { sourceHrid, actionType } of sources || []) {
        const sourceCost = costSource(targetHrid, { sourceHrid, actionType }, { ...deps, ...pricing, goldPerHour });
        if (!sourceCost) continue;
        const { pick, evaluation, timeCostPerUnit, effectiveCost } = sourceCost;
        costed += 1;
        const saving = targetAsk - effectiveCost;
        if (!(saving > 0)) {
            // An output left unpriced makes the cost an upper bound, so a miss on it proves nothing
            if (evaluation.partlyUnpriced) uncertain = true;
            continue;
        }
        alternatives.push({
            sourceHrid,
            actionType,
            costPerUnit: evaluation.costPerUnit,
            timeCostPerUnit,
            effectiveCost,
            saving,
            // Per hour of alchemy: the saving rate, over and above the gold rate when one is set
            savingPerHour: evaluation.secondsPerUnit > 0 ? (saving * 3600) / evaluation.secondsPerUnit : null,
            // Selling the made item instead of using it: bid after tax against the same cost and time
            sellingPerUnit: targetSell === null || targetSell === undefined ? null : targetSell - effectiveCost,
            secondsPerUnit: evaluation.secondsPerUnit,
            // Source copies an hour of this uses up, to hold against what the market supplies
            sourceUnitsPerHour: sourceUseOf(pick.result, evaluation),
            partlyUnpriced: evaluation.partlyUnpriced,
            unpriced: evaluation.unpriced ?? [],
            kept: evaluation.kept,
            result: pick.result,
        });
    }
    alternatives.sort((a, b) => a.effectiveCost - b.effectiveCost);
    return {
        targetAsk,
        alternatives: alternatives.slice(0, limit),
        // A losing route with an unpriced output is an upper-bound cost, so its miss is not proof;
        // the line still says nothing won, marked so (noRouteUncertain) rather than staying silent
        noCheaperRoute: costed > 0 && !truncated && alternatives.length === 0,
        noRouteUncertain: uncertain,
        truncated,
    };
}

/** The coin item, a coinify's whole base output */
const COIN_HRID = '/items/coin';
const COWBELL_HRID = '/items/cowbell';

/**
 * A cowbell's worth as the treasure tracker counts it: a bag of ten's sell price less the bag tax, split ten ways,
 * or 0 when the tracker is set to "Cowbells at zero". Null when that cannot be read (no bag price, no tracker).
 * @returns {number|null}
 */
function cowbellWorth() {
    const worth = treasureTracker()?.cowbellWorth?.();
    return Number.isFinite(worth) ? worth : null;
}

/**
 * The alchemy actions one item can be put through, from its details.
 * @param {Object|null} details
 * @returns {Array<'decompose'|'transmute'|'coinify'>}
 */
function alchemyActionsOf(details) {
    const alchemy = details?.alchemyDetail;
    if (!alchemy) return [];
    const actions = [];
    if (alchemy.decomposeItems?.length) actions.push('decompose');
    if (alchemy.transmuteDropTable?.length) actions.push('transmute');
    if (alchemy.isCoinifiable === true) actions.push('coinify');
    return actions;
}

/**
 * What one action's outputs are worth at one set of sale prices: everything the route counts as made, the returned
 * copy of a transmute's input aside (it is not sold). Coins count at their face whatever the prices are.
 * @param {'decompose'|'transmute'|'coinify'} actionType
 * @param {Object} result - A calculator result
 * @param {Object} details - The input item's details
 * @param {Object} pricing - As `outputPricing` takes it, every output sold
 * @returns {number} Value per action; an output with no price adds nothing
 */
function outputsValue(actionType, result, details, pricing) {
    const basis = alchemyRunBasis(result);
    if (!basis) return 0;
    if (actionType === 'coinify') {
        const made = alchemySourceUnitCost(result, details, {
            ...pricing,
            actionType,
            targetHrid: COIN_HRID,
            inputPrice: 0,
        });
        return made ? made.targetPerAction + made.creditPerAction : 0;
    }
    if (actionType === 'decompose') {
        const step = selfUseDecompose(result, details, { ...pricing, ownUseCost: 0 });
        return step ? step.outputValuePerHour / basis.actionsPerHour : 0;
    }
    const table = details?.alchemyDetail?.transmuteDropTable || [];
    const others = { alchemyDetail: { transmuteDropTable: table.filter((drop) => drop.itemHrid !== result.itemHrid) } };
    const held = selfUseTransmuteHeld(result, others, { ...pricing, sellPrice: 0 });
    return held ? held.outputValuePerHour / basis.actionsPerHour : 0;
}

/**
 * Whether buy offers cover a run's outputs: what they bring at the best buy offers is at least
 * {@link MIN_BUYER_PERCENT}% of what the same outputs are valued at on the player's sell side, weighted by their
 * expected amounts, both before tax.
 * @param {string} actionType
 * @param {Object} result - A calculator result
 * @param {Object} details - The input item's details
 * @param {Object|null} buyers - `{listed, offered}` output pricing; null when the player sells into buy offers,
 *   which backs every route
 * @returns {{backed: boolean, buyersPay: number|null}} `buyersPay` is per input unit
 */
function alchemyBacking(actionType, result, details, buyers) {
    if (!buyers) return { backed: true, buyersPay: null };
    const listed = outputsValue(actionType, result, details, buyers.listed);
    const offered = outputsValue(actionType, result, details, buyers.offered);
    // A hair of slack, so exactly 70% is not lost to the sums' rounding
    const backed = offered * 100 >= listed * MIN_BUYER_PERCENT * (1 - 1e-9);
    return { backed, buyersPay: offered / (alchemyRunBasis(result)?.bulk || 1) };
}

/**
 * Find the alchemy actions that pay more for one unit you hold than selling it does.
 *
 * The held unit is worth its bid after tax; the action's outputs are valued the way the buying
 * path values them (a kept output at its ask, any other sold after tax, a crate opened, a
 * transmute's self-return at the same bid after tax), less the coin, catalyst and tea spend and
 * the time at the gold rate. Per unit of the item, not per action: a bulk action eats several.
 *
 * @param {string} itemHrid
 * @param {Object} deps
 * @param {(hrid: string) => Object|null} deps.getItemDetails
 * @param {(hrid: string) => number|null} deps.bidOf - A real bid before tax, null when unpriced or estimated
 * @param {(hrid: string) => number|null} deps.askOf - A real ask, null when unpriced or estimated
 * @param {(hrid: string) => number|null} deps.sellOf - A real bid after tax, null when unpriced or estimated
 * @param {(actionType: string, hrid: string) => Array<Object>} deps.candidatesOf - Calculator results, one
 *   per buyable catalyst/tea setup
 * @param {(hrid: string) => boolean} [deps.isWanted] - The keep list; absent, nothing is kept
 * @param {Function} [deps.containerValue] - A kept crate's opened value at the ask
 * @param {Function} [deps.sellContainerValue] - An unwanted crate's opened value, contents sold after tax
 * @param {number} [deps.goldPerHour=0] - The player's gold rate; 0 leaves time free
 * @param {{listed: Object, offered: Object}|null} [deps.buyers] - For a player who sells by listing: the outputs'
 *   untaxed pricing on the sell side and at the best buy offers ({@link alchemyBacking}); absent, every route is backed
 * @returns {{sellValue: number|null, routes: Array<Object>}} `sellValue` is the bid after tax, null without a real
 *   bid (then no route is looked for). Only routes that beat selling, those buy offers cover first and best margin
 *   first within each, each `{backed, buyersPay, actionType, valuePerUnit, sellValue, margin, secondsPerUnit, timeCostPerUnit, partlyUnpriced, kept}`;
 *   `valuePerUnit` is what one unit yields after spend and time, so `margin = valuePerUnit - sellValue`.
 */
export function findAlchemySellRoutes(itemHrid, deps) {
    const { getItemDetails, bidOf, askOf, sellOf, candidatesOf, isWanted, containerValue, sellContainerValue } = deps;
    const goldPerHour = Math.max(0, Number(deps.goldPerHour) || 0);
    const bid = bidOf(itemHrid);
    if (bid === null || bid === undefined || !(bid > 0)) return { sellValue: null, routes: [] };
    const sellValue = calculatePriceAfterTax(bid);
    if (!(sellValue > 0)) return { sellValue: null, routes: [] };
    const details = getItemDetails(itemHrid);
    const pricing = {
        priceOf: askOf,
        containerValue,
        isWanted: typeof isWanted === 'function' ? isWanted : () => false,
        sellOf,
        sellContainerValue,
    };
    const routes = [];
    // The best action that did NOT beat selling, so the tooltip can say why nothing is drawn
    let bestLoser = null;
    for (const actionType of alchemyActionsOf(details)) {
        const candidates = candidatesOf(actionType, itemHrid);
        const evaluate = (result) => {
            const basis = alchemyRunBasis(result);
            if (!basis) return null;
            let netPerAction;
            let partlyUnpriced;
            let unpriced;
            let kept;
            if (actionType === 'decompose') {
                const step = selfUseDecompose(result, details, { ...pricing, ownUseCost: sellValue });
                if (!step) return null;
                ({ netPerAction, partlyUnpriced, unpriced, kept } = step);
            } else if (actionType === 'transmute') {
                const held = selfUseTransmuteHeld(result, details, { ...pricing, sellPrice: bid });
                if (!held) return null;
                ({ netPerAction, partlyUnpriced, unpriced, kept } = held);
            } else {
                // A coinify's output is its coins at face value, the rest its bonus drops
                const made = alchemySourceUnitCost(result, details, {
                    ...pricing,
                    actionType,
                    targetHrid: COIN_HRID,
                    inputPrice: sellValue,
                });
                if (!made) return null;
                netPerAction = made.targetPerAction + made.creditPerAction - made.spendPerAction;
                ({ partlyUnpriced, unpriced, kept } = made);
            }
            if (!Number.isFinite(netPerAction)) return null;
            const secondsPerUnit = 3600 / (basis.actionsPerHour * basis.bulk);
            const timeCostPerUnit = (secondsPerUnit / 3600) * goldPerHour;
            const margin = netPerAction / basis.bulk - timeCostPerUnit;
            const backing = alchemyBacking(actionType, result, details, deps.buyers);
            return {
                ...backing,
                margin,
                secondsPerUnit,
                timeCostPerUnit,
                partlyUnpriced,
                unpriced: unpriced ?? [],
                kept,
            };
        };
        // A missing output price only lowers the margin, so the best partial figure is a lower bound
        const best = (score) => bestSelfUseCandidate(candidates, score, 'margin', { rankPartial: true });
        // A winning setup buy offers cover is not displaced by a richer one they do not
        const covered = best((result) => {
            const found = evaluate(result);
            return found?.backed ? found : null;
        });
        const pick = covered?.evaluation?.margin > 0 ? covered : best(evaluate);
        const evaluation = pick?.evaluation;
        if (!evaluation) continue;
        if (!(evaluation.margin > 0)) {
            // A route worth nothing (every output unpriced) is not a comparison
            if (!(sellValue + evaluation.margin > 0)) continue;
            if (!bestLoser || evaluation.margin > bestLoser.margin) {
                bestLoser = {
                    actionType,
                    valuePerUnit: sellValue + evaluation.margin,
                    sellValue,
                    margin: evaluation.margin,
                    secondsPerUnit: evaluation.secondsPerUnit,
                    timeCostPerUnit: evaluation.timeCostPerUnit,
                    partlyUnpriced: evaluation.partlyUnpriced,
                    unpriced: evaluation.unpriced,
                };
            }
            continue;
        }
        routes.push({
            actionType,
            backed: evaluation.backed,
            buyersPay: evaluation.buyersPay,
            valuePerUnit: sellValue + evaluation.margin,
            sellValue,
            margin: evaluation.margin,
            secondsPerUnit: evaluation.secondsPerUnit,
            timeCostPerUnit: evaluation.timeCostPerUnit,
            partlyUnpriced: evaluation.partlyUnpriced,
            unpriced: evaluation.unpriced,
            kept: evaluation.kept,
            // The setup the figure was worked out on: what an hour of it trades
            result: pick.result,
        });
    }
    routes.sort((a, b) => Number(b.backed) - Number(a.backed) || b.margin - a.margin);
    // The unbacked take what the limit leaves, and the best of them stays even when it leaves nothing
    const limit = deps.limit ?? MAX_ALTERNATIVES;
    const covered = routes.filter((route) => route.backed).slice(0, limit);
    const uncovered = routes.filter((route) => !route.backed).slice(0, Math.max(1, limit - covered.length));
    const found = { sellValue, routes: [...covered, ...uncovered] };
    // Only when no route wins: the best one that lost,
    // `{actionType, valuePerUnit, sellValue, margin, secondsPerUnit, timeCostPerUnit, partlyUnpriced, unpriced}`
    if (!found.routes.length && bestLoser) found.bestLoser = bestLoser;
    return found;
}

// ---- Live wiring: the market, the calculator and the keep list ----

/**
 * Most uncached calculator runs one hover call makes itself (one run is every catalyst/tea
 * setup of one source, about 2 ms). A target with more sources to run than this is worked
 * out in the background, a slice at a time, and the tooltip line drawn when it is done.
 */
export const SYNC_SOURCE_RUNS = 4;

/** How long one background slice runs before it yields to the page */
const SLICE_MS = 8;

/** Background passes before a job stops re-checking a cache that prices keep emptying */
const MAX_JOB_PASSES = 3;

/** The action type every calculator run belongs to */
const ALCHEMY_ACTION_TYPE = '/action_types/alchemy';

/** The catalysts every setup search weighs, as the calculator names them */
const CATALYST_HRIDS = {
    coinify: '/items/catalyst_of_coinification',
    decompose: '/items/catalyst_of_decomposition',
    transmute: '/items/catalyst_of_transmutation',
    prime: '/items/prime_catalyst',
};

/**
 * Per source: `{raw, signature, generation, list}` — the calculator's setups, the prices they
 * were run on, and the buyable ones under the price snapshot last checked
 */
const candidateCache = new Map();
/** Per target, gold rate and keep list: the finished alternatives */
const resultCache = new Map();
/** Per item, gold rate and keep list: the finished "Instead of selling" routes */
const sellCache = new Map();
/** Setups run for a held item the market has no ask for, its input priced at its bid; never shared with the buying path */
const heldCandidateCache = new Map();
/** Character and five-minute bucket: a change empties both caches */
let candidateStamp = null;
/** Every price input as well: a change empties the result cache only */
let resultStamp = null;
/** Running background jobs, by result key */
const jobs = new Map();
/** Bumped by clearInsteadCache, so a running job knows its caches went away */
let jobEpoch = 0;
/** The setup prices of one action type, memoized per price snapshot */
const setupSignatures = new Map();
/** The alchemy drinks resolveActionContext returned at the last syncStamps */
let resolvedDrinkHrids = [];
/** Per bonus-drop target: its best-ranked sources under the current price snapshot */
const bonusRanks = new Map();
/**
 * Bumped on every market price-update notification (a fetch or a burst of order-book patches)
 * and on every pushed value-map refresh (`market_item_values_updated`)
 */
let priceGeneration = 0;
let listeningForPrices = false;

/** One price change: every figure cached so far is from the old prices */
function onPricesChanged() {
    priceGeneration += 1;
}

/**
 * Start listening for price changes, once.
 *
 * A fresher order-book patch is served by getPrice() without moving the fetch time; the
 * market's price-update notification is what says a price changed. The hourly value-map
 * push swaps the tradable bands `reconcileBook` clamps every ask and bid to
 * (`applyMarketValuesMessage`), outside the market's notification, so it is observed too.
 * @returns {void}
 */
function listenForPrices() {
    if (listeningForPrices) return;
    if (typeof marketAPI?.on === 'function') marketAPI.on(onPricesChanged);
    if (typeof dataManager?.on === 'function') dataManager.on('market_item_values_updated', onPricesChanged);
    listeningForPrices = true;
}

/**
 * Stop listening for price changes (the tooltip feature's teardown) and stop any background
 * work. The next lookup listens again.
 * @returns {void}
 */
export function stopInsteadListeners() {
    jobEpoch += 1;
    jobs.clear();
    // Prices can move while nothing is listening, so nothing cached before now may be served
    // after the next lookup subscribes again
    priceGeneration += 1;
    if (!listeningForPrices) return;
    if (typeof marketAPI?.off === 'function') marketAPI.off(onPricesChanged);
    if (typeof dataManager?.off === 'function') dataManager.off('market_item_values_updated', onPricesChanged);
    listeningForPrices = false;
}

/**
 * The settings behind the player's profit pricing: the mode and each side's patient tick
 * (the keys of `PRICING_SIDE_SETTING_KEYS`, repeated rather than imported because the modules that
 * name them subscribe to market events on load).
 */
const PRICING_SETTINGS = ['profitCalc_pricingMode', 'profitCalc_patientTickBuy', 'profitCalc_patientTickSell'];

/**
 * The player's profit pricing: the mode and each side's patient tick. Every price this module
 * reads, and every calculator run it caches, depends on it, so a change misses every cache.
 * @returns {string}
 */
export function pricingSignature() {
    try {
        return PRICING_SETTINGS.map((key) => String(config.getSettingValue?.(key, ''))).join(',');
    } catch {
        return '';
    }
}

/**
 * The price part of the snapshot: a fetch, a notification, a value-map push.
 * @returns {string}
 */
function priceKey() {
    return `${marketAPI?.lastFetchTimestamp ?? ''}|${priceGeneration}`;
}

/** The buff types the calculator reads for alchemy from personal and achievement buffs */
const ALCHEMY_BUFF_TYPES = [
    '/buff_types/efficiency',
    '/buff_types/action_speed',
    '/buff_types/rare_find',
    '/buff_types/essence_find',
];

/**
 * Everything other than prices a calculator run reads, so a change of setup empties the
 * cached runs: the alchemy drinks and equipment as the calculator resolves them (a saved
 * loadout, a tea out of stock), the alchemy level, the house rooms, and the alchemy buffs
 * (consumable, guild, achievement, personal, community). Anything this misses still ages out
 * with the five-minute bucket.
 * @returns {string}
 */
function characterSetupSignature() {
    try {
        const { equipment, drinks } = resolveActionContext(ALCHEMY_ACTION_TYPE);
        const entries = equipment instanceof Map ? [...equipment] : Object.entries(equipment || {});
        const gear = entries
            .map(([slot, item]) => `${slot}:${item?.itemHrid ?? ''}+${item?.enhancementLevel ?? 0}`)
            .sort()
            .join(',');
        const drinkList = (drinks || []).map((drink) => drink?.itemHrid ?? '').join(',');
        resolvedDrinkHrids = (drinks || []).map((drink) => drink?.itemHrid).filter(Boolean);
        const skills = dataManager.getSkills?.() || [];
        const level = skills.find((skill) => skill?.skillHrid === '/skills/alchemy')?.level ?? '';
        const rooms = dataManager.getHouseRooms?.();
        const house = [...(rooms instanceof Map ? rooms : [])]
            .map(([hrid, room]) => `${hrid}:${room?.level ?? room}`)
            .sort()
            .join(',');
        const character = dataManager.characterData;
        const buffs = JSON.stringify([
            character?.consumableActionTypeBuffsMap?.[ALCHEMY_ACTION_TYPE] ?? null,
            character?.guildActionTypeBuffsMap?.[ALCHEMY_ACTION_TYPE] ?? null,
            character?.communityBuffs ?? null,
            ALCHEMY_BUFF_TYPES.map((type) => [
                dataManager.getAchievementBuffFlatBoost?.(ALCHEMY_ACTION_TYPE, type) ?? 0,
                dataManager.getPersonalBuffFlatBoost?.(ALCHEMY_ACTION_TYPE, type) ?? 0,
            ]),
        ]);
        // Talismans ride on the equipment Map's own property, not in its entries, so the keep chance is added here
        const keep = talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation);
        return [dataManager.getBuffStateVersion?.() ?? '', gear, drinkList, level, house, buffs, keep].join('|');
    } catch (error) {
        console.error('[AlchemyInstead] Setup signature failed:', error);
        // Never reuse a run whose setup could not be read
        return `unread:${Date.now()}`;
    }
}

/**
 * The alchemy setup (gear, drinks, level, house, buffs, keep chance) as one string, for a caller
 * that memoizes figures built on this module and must notice a change of setup.
 * @returns {string}
 */
export function alchemySetupSignature() {
    return characterSetupSignature();
}

/**
 * Bring both caches up to the current snapshot. Calculator runs outlive a price change (each
 * is re-checked against the prices it ran on before reuse) but not a change of character,
 * setup or bucket; finished alternatives outlive neither.
 * @returns {void}
 */
function syncStamps() {
    listenForPrices();
    const hard = [
        dataManager.currentCharacterId ?? '',
        Math.floor(Date.now() / CACHE_BUCKET_MS),
        characterSetupSignature(),
        pricingSignature(),
    ].join('|');
    if (hard !== candidateStamp) {
        candidateCache.clear();
        candidateStamp = hard;
    }
    const full = `${hard}|${priceKey()}`;
    if (full !== resultStamp) {
        resultCache.clear();
        sellCache.clear();
        heldCandidateCache.clear();
        setupSignatures.clear();
        bonusRanks.clear();
        resultStamp = full;
    }
}

/**
 * Forget every cached figure and stop any background work.
 * @returns {void}
 */
export function clearInsteadCache() {
    candidateCache.clear();
    resultCache.clear();
    sellCache.clear();
    heldCandidateCache.clear();
    setupSignatures.clear();
    resolvedDrinkHrids = [];
    bonusRanks.clear();
    jobs.clear();
    jobEpoch += 1;
    candidateStamp = null;
    resultStamp = null;
    sourceIndex = null;
    sourceIndexOf = null;
    bonusIndex = null;
    bonusIndexOf = null;
}

/**
 * A price you could actually trade at, on one side: the order book's. A value-map
 * estimate is no listing, and neither is a player's custom price override — a route
 * costed on either could not be bought at the figure shown.
 * @param {string} hrid
 * @param {'buy'|'sell'} side - Which of the player's profit prices to read
 * @returns {number|null}
 */
function realPrice(hrid, side) {
    // The player's profit pricing for this side (their mode and patient tick), the same
    // read the Profits lines and self-use lines make. A buy-side override is what the
    // calculator costs a catalyst or tea with, so the override checked is this side's.
    const info = getItemPriceInfo(hrid, { context: 'profit', side, marketQuote: true });
    if (info.price === null || info.price === undefined || info.source !== 'book') return null;
    return info.price;
}

/**
 * A setup is buyable when its catalyst and teas have real asks.
 * @param {Object} result
 * @returns {boolean}
 */
function buyableSetup(result) {
    return ![result?.winningCatalystHrid, ...(result?.consumableCosts ?? []).map((c) => c?.itemHrid)]
        .filter(Boolean)
        .some((hrid) => realPrice(hrid, 'buy') === null);
}

/**
 * One price exactly as the calculator reads it for a setup: the profit context's buy side
 * (under this module's pricing mode, which the caller sets).
 * @param {string} hrid
 * @returns {string}
 */
function calculatorBuyPrice(hrid) {
    const info = getItemPriceInfo(hrid, { context: 'profit', side: 'buy' });
    return `${hrid}=${info?.price ?? ''}:${info?.source ?? ''}`;
}

/**
 * Every price a calculator run of one action type depends on that is not the source's
 * own: the catalysts (an unpriced one is left out of the search, a priced one is charged)
 * and the alchemy drinks (charged, and an unpriced one drops the tea setups).
 * @param {string} actionType
 * @param {Array<Object>} raw - The run's setups, for any drink they charged
 * @returns {string}
 */
function setupSignature(actionType, raw) {
    const drinks = new Set();
    const slots = dataManager.getActionDrinkSlots?.(ALCHEMY_ACTION_TYPE);
    for (const drink of Array.isArray(slots) ? slots : []) {
        if (drink?.itemHrid) drinks.add(drink.itemHrid);
    }
    // A saved loadout's drinks are the ones the calculator uses; an unpriced one is in neither
    // the slots nor any result (the calculator leaves its tea setups out), so only the resolved
    // context, read at the last syncStamps, can say its price is part of this run
    for (const hrid of resolvedDrinkHrids) drinks.add(hrid);
    for (const result of raw) {
        for (const cost of result?.consumableCosts ?? []) {
            if (cost?.itemHrid) drinks.add(cost.itemHrid);
        }
    }
    const hrids = [CATALYST_HRIDS[actionType], CATALYST_HRIDS.prime, ...[...drinks].sort()].filter(Boolean);
    const key = `${actionType}|${hrids.join(',')}`;
    if (!setupSignatures.has(key)) {
        setupSignatures.set(key, hrids.map(calculatorBuyPrice).join(','));
    }
    return setupSignatures.get(key);
}

/**
 * The prices one calculator run depends on: the source's own buy price (the calculator
 * runs nothing for an unpriced source) and the setup prices.
 * @param {string} actionType
 * @param {string} hrid
 * @param {Array<Object>} raw
 * @returns {string}
 */
function runSignature(actionType, hrid, raw) {
    const own = calculatorBuyPrice(hrid);
    return `${own}|${setupSignature(actionType, raw)}`;
}

/**
 * Whether one source's setups can be read without a calculator run.
 * @param {string} actionType
 * @param {string} hrid
 * @returns {boolean}
 */
function candidatesReady(actionType, hrid) {
    const entry = candidateCache.get(`${actionType}|${hrid}`);
    if (!entry) return false;
    if (entry.generation === priceKey()) return true;
    return entry.signature === runSignature(actionType, hrid, entry.raw);
}

/**
 * Every buyable catalyst/tea setup of one action on one source. The calculator run is
 * cached for the character and five-minute bucket and reused across price changes that
 * leave the prices it ran on alone; which setups are buyable is re-checked per price change.
 * @param {string} actionType
 * @param {string} hrid
 * @returns {Array<Object>}
 */
function liveCandidates(actionType, hrid) {
    const key = `${actionType}|${hrid}`;
    const generation = priceKey();
    let entry = candidateCache.get(key);
    if (entry && entry.generation !== generation) {
        if (entry.signature === runSignature(actionType, hrid, entry.raw)) {
            entry.generation = generation;
            entry.list = null;
        } else {
            entry = null;
        }
    }
    if (!entry) {
        let raw = [];
        try {
            raw = alchemyProfitCalculator.calculateCandidateResults?.(actionType, hrid) ?? [];
            if (raw.length === 0) {
                let single = null;
                if (actionType === 'decompose') single = alchemyProfitCalculator.calculateDecomposeProfit(hrid, 0);
                else if (actionType === 'transmute') single = alchemyProfitCalculator.calculateTransmuteProfit(hrid);
                else if (actionType === 'coinify') single = alchemyProfitCalculator.calculateCoinifyProfit?.(hrid, 0);
                raw = [single].filter(Boolean);
            }
        } catch (error) {
            console.error('[AlchemyInstead] Candidate setups failed for', hrid, error);
            raw = [];
        }
        entry = { raw, signature: runSignature(actionType, hrid, raw), generation, list: null };
        candidateCache.set(key, entry);
    }
    if (entry.list === null) {
        try {
            entry.list = entry.raw.filter(buyableSetup);
        } catch (error) {
            console.error('[AlchemyInstead] Setup prices failed for', hrid, error);
            entry.list = [];
        }
    }
    return entry.list;
}

/**
 * The setups of one action on an item you hold that the market has no ask for. The calculator
 * prices its input at the buy side and gives up without one, though a held unit only needs its
 * bid; so the run prices this one item at its bid (the selling comparison replaces the input
 * cost with the bid after tax anyway). Kept apart from {@link candidateCache}, whose runs are
 * the buying path's and must never see an input priced off the bid.
 * @param {string} actionType
 * @param {string} hrid
 * @param {number} bid - The held item's real bid
 * @returns {Array<Object>}
 */
function heldCandidates(actionType, hrid, bid) {
    const key = `${actionType}|${hrid}|${bid}`;
    if (heldCandidateCache.has(key)) return heldCandidateCache.get(key);
    let list = [];
    const heldBid = (itemHrid) => (itemHrid === hrid ? bid : null);
    try {
        let raw = alchemyProfitCalculator.calculateCandidateResults?.(actionType, hrid, heldBid) ?? [];
        if (raw.length === 0) {
            let single = null;
            if (actionType === 'decompose') {
                single = alchemyProfitCalculator.calculateDecomposeProfit(hrid, 0, false, null, null, null, heldBid);
            } else if (actionType === 'transmute') {
                single = alchemyProfitCalculator.calculateTransmuteProfit(hrid, false, null, null, null, 0, heldBid);
            } else if (actionType === 'coinify') {
                single = alchemyProfitCalculator.calculateCoinifyProfit?.(hrid, 0, false, null, null, null, heldBid);
            }
            raw = [single].filter(Boolean);
        }
        list = raw.filter(buyableSetup);
    } catch (error) {
        console.error('[AlchemyInstead] Held-item setups failed for', hrid, error);
        list = [];
    }
    heldCandidateCache.set(key, list);
    return list;
}

/**
 * The sources a lookup would still run the calculator for: a source without a real ask or
 * without item details is skipped before its setups are asked for.
 * @param {Array<{sourceHrid: string, actionType: string}>} sources
 * @returns {Array<{sourceHrid: string, actionType: string}>}
 */
function sourcesToRun(sources) {
    return sources.filter(
        ({ sourceHrid, actionType }) =>
            !candidatesReady(actionType, sourceHrid) &&
            realPrice(sourceHrid, 'buy') !== null &&
            Boolean(dataManager.getItemDetails(sourceHrid))
    );
}

/**
 * The success rates a bonus-source ranking weighs, worked out the way the calculator does: base
 * rate, the character's under-level penalty (memoized per item level), the live tea, and each
 * catalyst with a real ask. Read once per ranking; a calculator that cannot answer leaves the
 * flat base rate in place.
 * @returns {((actionType: string, details: Object, baseRate: number) => Array<{rate: number, catalystPrice: number, teaPerAction: number}>)|undefined}
 */
export function makeRateChoices() {
    const calc = alchemyProfitCalculator;
    if (
        typeof calc?.getUnderLevelPenalty !== 'function' ||
        typeof calc?.calculateSuccessRateBreakdown !== 'function' ||
        typeof calc?.catalystSuccessBonus !== 'function'
    ) {
        return undefined;
    }
    try {
        const context = resolveActionContext(ALCHEMY_ACTION_TYPE);
        const { equipment, drinks } = context;
        const gameData = dataManager.getInitClientData?.();
        const itemDetailMap = gameData?.itemDetailMap;
        const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);
        // Conservation (talisman Special line) keeps this share of the catalysts a success would use up, so a
        // catalyst costs that much less per success, the same share the calculator's catalyst line takes off
        const conservation = Math.min(1, Math.max(0, talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation)));
        // A tea counts only when it can be bought, the same real-ask rule buyableSetup applies to the
        // candidates; without it the ranking scores the no-tea setup alone
        const teaHrids = (drinks || []).map((drink) => drink?.itemHrid).filter(Boolean);
        const teaBuyable = teaHrids.length > 0 && teaHrids.every((hrid) => realPrice(hrid, 'buy') !== null);
        const teaSetups = [{ tea: 0, drinkSlots: [], teaCostPerHour: 0 }];
        if (teaBuyable) {
            // The same hourly drink spend the full costing charges (drinks per hour at the character's
            // Drink Concentration, each at its ask)
            const teaCostPerHour = calculateTeaCostsPerHour({
                drinkSlots: drinks,
                drinkConcentration,
                itemDetailMap,
                getItemPrice: (hrid) => realPrice(hrid, 'buy'),
            }).totalCostPerHour;
            teaSetups.push({
                // The Alchemy Success of the drinks being priced, as the costing reads it
                tea: calc.successBonusFromContext?.(context) ?? calc.calculateSuccessRateBreakdown(1, 0).tea,
                drinkSlots: drinks,
                teaCostPerHour,
                context,
            });
        }
        // Actions per hour with efficiency, as the full costing divides the hourly spend by it
        const rates = new Map();
        const actionsPerHourOf = (actionType, level, index, setupContext, drinkSlots) => {
            const key = `${index}|${actionType}|${level}`;
            if (!rates.has(key)) {
                const actionDetails = gameData?.actionDetailMap?.[`/actions/alchemy/${actionType}`];
                const stats = actionDetails
                    ? calculateActionStats(actionDetails, {
                          skills: dataManager.getSkills(),
                          equipment,
                          actionContext: setupContext,
                          itemDetailMap,
                          includeCommunityBuff: true,
                          includeBreakdown: true,
                          levelRequirementOverride: level,
                      })
                    : null;
                // calculateActionStats leaves drink speed out; the full costing folds the tea speed in
                // afterwards, so do the same or a speed tea's hourly spend lands on too few actions
                const actionTime =
                    stats && typeof calc.actionSpeedStats === 'function'
                        ? calc.actionSpeedStats(actionDetails, {
                              equipment,
                              itemDetailMap,
                              drinkSlots: drinkSlots || [],
                              drinkConcentration,
                              actionTime: stats.actionTime,
                          }).actionTime
                        : stats?.actionTime;
                rates.set(key, stats ? calculateActionsPerHour(actionTime) * (1 + stats.totalEfficiency / 100) : null);
            }
            return rates.get(key);
        };
        const penalties = new Map();
        const catalysts = new Map();
        const catalystsFor = (actionType) => {
            if (!catalysts.has(actionType)) {
                const list = [{ bonus: 0, price: 0 }];
                for (const hrid of [CATALYST_HRIDS[actionType], CATALYST_HRIDS.prime]) {
                    const price = hrid ? realPrice(hrid, 'buy') : null;
                    if (price !== null) list.push({ bonus: calc.catalystSuccessBonus(hrid), price });
                }
                catalysts.set(actionType, list);
            }
            return catalysts.get(actionType);
        };
        return (actionType, details, baseRate) => {
            const level = details?.itemLevel || 0;
            const choices = [];
            teaSetups.forEach(({ tea, drinkSlots, teaCostPerHour, context: setupContext }, index) => {
                const perHour =
                    teaCostPerHour > 0 ? actionsPerHourOf(actionType, level, index, setupContext, drinkSlots) : null;
                const teaPerAction = perHour > 0 ? teaCostPerHour / perHour : 0;
                const key = `${index}|${level}`;
                if (!penalties.has(key)) {
                    penalties.set(
                        key,
                        calc.getUnderLevelPenalty(level, null, { drinkSlots, itemDetailMap, equipment })
                    );
                }
                const penalty = penalties.get(key);
                for (const { bonus, price } of catalystsFor(actionType)) {
                    const rate = calc.calculateSuccessRateBreakdown(baseRate, bonus, tea, penalty).total;
                    choices.push({ rate, catalystPrice: price * (1 - conservation), teaPerAction });
                }
            });
            return choices;
        };
    } catch (error) {
        console.error('[AlchemyInstead] Success rates unavailable for ranking:', error);
        return undefined;
    }
}

/**
 * The price reads a bonus-source ranking makes: real book prices only, like the costing.
 * @returns {Object}
 */
function makeRankDeps() {
    return {
        getItemDetails: (hrid) => dataManager.getItemDetails(hrid),
        askOf: (hrid) => realPrice(hrid, 'buy'),
        sellOf: (hrid) => {
            const bid = realPrice(hrid, 'sell');
            return bid === null ? null : calculatePriceAfterTax(bid);
        },
        rateChoices: makeRateChoices(),
    };
}

/**
 * Keep the {@link BONUS_SOURCE_LIMIT} cheapest of a ranking.
 * @param {Array<{source: Object, cost: number}>} scored
 * @returns {{sources: Array<{sourceHrid: string, actionType: string}>, truncated: boolean}} `truncated` is
 *   true when the ranking held more sources than were kept
 */
function topRanked(scored) {
    const sources = scored
        .sort(
            (a, b) =>
                a.cost - b.cost ||
                a.source.sourceHrid.localeCompare(b.source.sourceHrid) ||
                a.source.actionType.localeCompare(b.source.actionType)
        )
        .slice(0, BONUS_SOURCE_LIMIT)
        .map(({ source }) => source);
    // Sources past the limit were never costed in full, so one of them might still win
    return { sources, truncated: scored.length > BONUS_SOURCE_LIMIT };
}

/**
 * Score one bonus source for the ranking.
 * @param {string} targetHrid
 * @param {{sourceHrid: string, actionType: string}} source
 * @param {Array<Object>} scored - Appended to
 * @param {Object} rankDeps - From {@link makeRankDeps}
 * @returns {void}
 */
function scoreBonusSource(targetHrid, source, scored, rankDeps) {
    const cost = bonusRankCost(targetHrid, source, rankDeps);
    if (cost !== null && Number.isFinite(cost)) scored.push({ source, cost });
}

/**
 * Rank a bonus drop's sources in slices that yield to the page, and keep the best few for
 * the current price snapshot.
 * @param {string} targetHrid
 * @param {number} epoch - The cache epoch the job started in
 * @returns {Promise<void>}
 */
async function rankBonusSources(targetHrid, epoch) {
    const stamp = resultStamp;
    const scored = [];
    const rankDeps = makeRankDeps();
    let sliceStart = Date.now();
    for (const source of bonusSourcesOf(targetHrid)) {
        scoreBonusSource(targetHrid, source, scored, rankDeps);
        if (Date.now() - sliceStart >= SLICE_MS) {
            await yieldToPage();
            if (epoch !== jobEpoch) return;
            sliceStart = Date.now();
        }
    }
    syncStamps();
    // Prices that moved during the ranking leave it for the next pass
    if (stamp === resultStamp) bonusRanks.set(targetHrid, topRanked(scored));
}

/**
 * Every source one lookup costs: the items whose base outputs include the target, and —
 * for a bonus drop — its best-ranked sources once they are ranked for this price snapshot.
 * @param {string} targetHrid
 * @returns {{sources: Array<{sourceHrid: string, actionType: string}>, ranked: boolean, truncated: boolean}}
 *   `ranked` is false while a bonus drop still waits for its ranking; `truncated` is true when the
 *   ranking kept only the best of more sources
 */
function lookupSources(targetHrid) {
    const base = sourcesOf(targetHrid);
    if (bonusSourcesOf(targetHrid).length === 0) return { sources: base, ranked: true, truncated: false };
    const best = bonusRanks.get(targetHrid);
    if (!best) return { sources: base, ranked: false, truncated: false };
    const seen = new Set(base.map(({ sourceHrid, actionType }) => `${actionType}|${sourceHrid}`));
    const extra = best.sources.filter(({ sourceHrid, actionType }) => !seen.has(`${actionType}|${sourceHrid}`));
    return { sources: [...base, ...extra], ranked: true, truncated: best.truncated };
}

/**
 * The key one lookup's finished result is cached under.
 * @param {string} targetHrid
 * @param {Set<string>} wanted
 * @returns {{key: string, goldPerHour: number}}
 */
function resultKey(targetHrid, wanted) {
    const goldPerHour = Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0);
    // The mark meaning is part of the key: the same marks keep and sell opposite outputs
    const keepKey = keptSignature(wanted);
    // The cowbell worth too: the treasure tracker's toggle changes every crate's value
    const cowbellKey = cowbellWorth() ?? '';
    return { key: `${targetHrid}|${goldPerHour}|${keepKey}|${pricingSignature()}|${cowbellKey}`, goldPerHour };
}

/**
 * The price reads every costing here shares, real book prices only: asks, bids after tax, and the
 * opened value of a crate at the ask (kept) or sold after tax (unwanted). Crate values are
 * memoized per call, so build one per lookup.
 * @returns {{askOf: Function, sellOf: Function, containerValue: Function, sellContainerValue: Function}}
 */
function makeMarketPricing() {
    const askOf = (hrid) => realPrice(hrid, 'buy');
    const sellOf = (hrid) => {
        const bid = realPrice(hrid, 'sell');
        return bid === null ? null : calculatePriceAfterTax(bid);
    };
    const containerDrops = (h) => dataManager.getInitClientData?.()?.openableLootDropMap?.[h] ?? null;
    // Inside a crate, coins are worth their face and cowbells what the treasure tracker counts them at: neither has
    // a book of its own, and leaving them out undervalued a Medium Artisan's Crate by about a third
    const crateItem = (priceOf) => (hrid) =>
        hrid === COIN_HRID ? 1 : hrid === COWBELL_HRID ? cowbellWorth() : priceOf(hrid);
    const crates = new Map();
    const containerValue = (hrid) => {
        if (!crates.has(`k|${hrid}`)) {
            crates.set(
                `k|${hrid}`,
                untaxedContainerValue(hrid, {
                    containerDrops,
                    // Real book asks only, like every kept output: no custom or value-map price
                    priceOf: crateItem(askOf),
                })
            );
        }
        return crates.get(`k|${hrid}`);
    };
    const sellContainerValue = (hrid) => {
        if (!crates.has(`s|${hrid}`)) {
            crates.set(
                `s|${hrid}`,
                untaxedContainerValue(hrid, {
                    containerDrops,
                    // The player's sell side after tax, like every other unwanted output; custom
                    // prices and value-map estimates are no listing
                    priceOf: crateItem(sellOf),
                })
            );
        }
        return crates.get(`s|${hrid}`);
    };
    return { askOf, sellOf, containerValue, sellContainerValue };
}

/**
 * The two output pricings {@link alchemyBacking} compares, before tax: the player's sell side and the best buy offer
 * on the board. Null when the pricing mode already sells into buy offers.
 * @returns {{listed: Object, offered: Object}|null}
 */
function makeBuyerPricing() {
    if (getPricingMode('profit', 'sell') === 'bid') return null;
    const containerDrops = (h) => dataManager.getInitClientData?.()?.openableLootDropMap?.[h] ?? null;
    const sold = (sellOf) => {
        // Coins and cowbells have no book: worth the same on both sides
        const priceOf = (hrid) => (hrid === COIN_HRID ? 1 : hrid === COWBELL_HRID ? cowbellWorth() : sellOf(hrid));
        const crates = new Map();
        const sellContainerValue = (hrid) => {
            if (!crates.has(hrid)) crates.set(hrid, untaxedContainerValue(hrid, { containerDrops, priceOf }));
            return crates.get(hrid);
        };
        return { priceOf: sellOf, sellOf, sellContainerValue, isWanted: () => false };
    };
    // The order as it stands, not a value: a price moved into the tradable range is one nobody offered
    const bestOffer = (hrid) => {
        const bid = marketAPI.getPrice(hrid, 0, { standing: true })?.bid;
        return bid > 0 ? bid : null;
    };
    const listed = (hrid) => realPrice(hrid, 'sell');
    // An offer for an output the figure counts as nothing would cover for one it does count
    const offered = (hrid) => (listed(hrid) === null ? null : bestOffer(hrid));
    return { listed: sold(listed), offered: sold(offered) };
}

/**
 * Work out one lookup now, every calculator run included, and cache it.
 * @param {string} targetHrid
 * @param {Set<string>} wanted
 * @returns {{targetAsk: number|null, alternatives: Array<Object>}}
 */
function computeAlternatives(targetHrid, wanted) {
    const { key, goldPerHour } = resultKey(targetHrid, wanted);
    if (!lookupSources(targetHrid).ranked) {
        // Off the hover only (runJob's last resort): rank in one go
        const scored = [];
        const rankDeps = makeRankDeps();
        for (const source of bonusSourcesOf(targetHrid)) scoreBonusSource(targetHrid, source, scored, rankDeps);
        bonusRanks.set(targetHrid, topRanked(scored));
    }
    const { sources, truncated } = lookupSources(targetHrid);
    let found = { targetAsk: null, alternatives: [], noCheaperRoute: false, truncated: false };
    if (sources.length > 0) {
        const { askOf, sellOf, containerValue, sellContainerValue } = makeMarketPricing();
        found = findAlchemyAlternatives(targetHrid, {
            sources,
            getItemDetails: (hrid) => dataManager.getItemDetails(hrid),
            askOf,
            sellOf,
            candidatesOf: liveCandidates,
            isWanted: (hrid) => isKeptForSelfUse(hrid, wanted ?? new Set()),
            containerValue,
            sellContainerValue,
            goldPerHour,
            truncated,
            limit: Infinity,
        });
    }
    // Every route is kept: which of them are shown depends on supply, decided when read
    if (found.alternatives.length > MAX_ALTERNATIVES) {
        const all = found.alternatives;
        found = { ...found, alternatives: all.slice(0, MAX_ALTERNATIVES), allAlternatives: all };
    }
    resultCache.set(key, found);
    return found;
}

/**
 * Give the page a turn between slices.
 * @returns {Promise<void>}
 */
function yieldToPage() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Run one lookup's calculator work in slices, then finish it.
 * @param {string} targetHrid
 * @param {Set<string>} wanted
 * @param {number} epoch - The cache epoch the job started in
 * @returns {Promise<{targetAsk: number|null, alternatives: Array<Object>, cancelled?: boolean}>}
 */
async function runJob(targetHrid, wanted, epoch) {
    const cancelled = { targetAsk: null, alternatives: [], cancelled: true };
    // Off the hover call: the tooltip draws everything else first
    await yieldToPage();
    for (let pass = 0; pass < MAX_JOB_PASSES; pass += 1) {
        if (epoch !== jobEpoch) return cancelled;
        syncStamps();
        const { key } = resultKey(targetHrid, wanted);
        if (resultCache.has(key)) return resultCache.get(key);
        if (!lookupSources(targetHrid).ranked) {
            await rankBonusSources(targetHrid, epoch);
            if (epoch !== jobEpoch) return cancelled;
            syncStamps();
            if (!lookupSources(targetHrid).ranked) continue;
        }
        const pending = sourcesToRun(lookupSources(targetHrid).sources);
        if (pending.length === 0) break;
        let sliceStart = Date.now();
        for (const { sourceHrid, actionType } of pending) {
            liveCandidates(actionType, sourceHrid);
            if (Date.now() - sliceStart >= SLICE_MS) {
                await yieldToPage();
                if (epoch !== jobEpoch) return cancelled;
                sliceStart = Date.now();
            }
        }
    }
    if (epoch !== jobEpoch) return cancelled;
    syncStamps();
    const { key } = resultKey(targetHrid, wanted);
    // Prices that kept moving for every pass leave a few runs to make here; it is still off the hover
    return resultCache.get(key) ?? computeAlternatives(targetHrid, wanted);
}

/**
 * The answer for a lookup that needs no source costed: nothing yields the target, or it
 * has no real ask to beat (what {@link findAlchemyAlternatives} answers then too).
 * @param {string} targetHrid
 * @returns {{targetAsk: null, alternatives: Array}|null} Null when the sources need costing
 */
function answerWithoutSources(targetHrid) {
    const none = { targetAsk: null, alternatives: [] };
    if (sourcesOf(targetHrid).length === 0 && bonusSourcesOf(targetHrid).length === 0) return none;
    const targetAsk = realPrice(targetHrid, 'buy');
    return targetAsk === null || !(targetAsk > 0) ? none : null;
}

/**
 * The live alternatives for one item, cached per snapshot: cheapest first with rarely sold sources
 * last, one the supply holds back carrying `supply` ({@link sourceSupply}).
 *
 * Synchronous, and never makes more than {@link SYNC_SOURCE_RUNS} calculator runs: a target
 * with more sources still to run, or a bonus drop whose sources are not yet ranked for these
 * prices, comes back `{pending: true}` with no alternatives, and the work carries on in the
 * background — {@link settleAlternatives} waits for it.
 * @param {string} targetHrid
 * @param {Set<string>} wanted - The character's keep list
 * @returns {{targetAsk: number|null, alternatives: Array<Object>, pending?: boolean}}
 */
export function liveAlternatives(targetHrid, wanted) {
    syncStamps();
    const { key } = resultKey(targetHrid, wanted);
    if (resultCache.has(key)) return withSupply(resultCache.get(key));
    const settled = answerWithoutSources(targetHrid);
    if (settled) {
        resultCache.set(key, settled);
        return settled;
    }
    const { sources, ranked } = lookupSources(targetHrid);
    if (!ranked || sourcesToRun(sources).length > SYNC_SOURCE_RUNS) {
        settleAlternatives(targetHrid, wanted);
        return { targetAsk: null, alternatives: [], pending: true };
    }
    return withSupply(computeAlternatives(targetHrid, wanted));
}

/**
 * The finished alternatives for one item: at once when cached, otherwise when the
 * background work started by {@link liveAlternatives} (or by this call) is done. A job
 * whose caches were cleared under it resolves `{cancelled: true}` with no alternatives.
 * @param {string} targetHrid
 * @param {Set<string>} wanted
 * @returns {Promise<{targetAsk: number|null, alternatives: Array<Object>, cancelled?: boolean}>}
 */
export async function settleAlternatives(targetHrid, wanted) {
    syncStamps();
    const { key } = resultKey(targetHrid, wanted);
    if (resultCache.has(key)) return withSupply(resultCache.get(key));
    if (!jobs.has(key)) {
        const epoch = jobEpoch;
        const job = (async () => {
            try {
                return await runJob(targetHrid, wanted, epoch);
            } catch (error) {
                console.error('[AlchemyInstead] Background routes failed for', targetHrid, error);
                return { targetAsk: null, alternatives: [] };
            } finally {
                if (epoch === jobEpoch) jobs.delete(key);
            }
        })();
        jobs.set(key, job);
    }
    return withSupply(await jobs.get(key));
}

/**
 * The alchemy actions that pay more than selling one unit of an item, cached per price snapshot.
 * Synchronous: an item has at most three actions, so at most three calculator runs (shared with
 * the buying path's cache), under the sync budget {@link SYNC_SOURCE_RUNS}. An item with no real
 * bid or no alchemy action runs nothing.
 * @param {string} itemHrid
 * Every output is sold after tax whatever the keep list says.
 * @returns {{sellValue: number|null, routes: Array<Object>}}
 */
export function liveSellRoutes(itemHrid) {
    syncStamps();
    // Outputs are always sold: no keep list in the key
    const { key, goldPerHour } = resultKey(itemHrid, new Set());
    if (sellCache.has(key)) return sellCache.get(key);
    let found = { sellValue: null, routes: [] };
    // No bid or no action: nothing to run the calculator for
    const bid = realPrice(itemHrid, 'sell');
    if (alchemyActionsOf(dataManager.getItemDetails(itemHrid)).length > 0 && bid !== null) {
        try {
            found = findAlchemySellRoutes(itemHrid, sellRouteDeps(itemHrid, bid, goldPerHour));
        } catch (error) {
            console.error('[AlchemyInstead] Selling routes failed for', itemHrid, error);
        }
    }
    sellCache.set(key, found);
    return found;
}

/** What {@link findAlchemySellRoutes} reads, live */
function sellRouteDeps(itemHrid, bid, goldPerHour) {
    const { askOf, sellOf, containerValue, sellContainerValue } = makeMarketPricing();
    // With no ask the calculator cannot price the input, so the run is priced at the bid instead
    const hasAsk = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy' })?.price != null;
    return {
        getItemDetails: (hrid) => dataManager.getItemDetails(hrid),
        bidOf: (hrid) => realPrice(hrid, 'sell'),
        askOf,
        sellOf,
        candidatesOf: (actionType, hrid) =>
            hasAsk ? liveCandidates(actionType, hrid) : heldCandidates(actionType, hrid, bid),
        isWanted: () => false,
        containerValue,
        sellContainerValue,
        goldPerHour,
        buyers: makeBuyerPricing(),
    };
}

/**
 * One action's "Instead of selling" route on one catalyst (or none).
 * @param {string} itemHrid
 * @param {string} actionType
 * @param {string|null} catalystHrid
 * @returns {Object|null} Null where that setup does not beat selling
 */
export function liveSellRouteOnCatalyst(itemHrid, actionType, catalystHrid) {
    syncStamps();
    const bid = realPrice(itemHrid, 'sell');
    if (bid === null) return null;
    const deps = sellRouteDeps(itemHrid, bid, resultKey(itemHrid, new Set()).goldPerHour);
    const found = findAlchemySellRoutes(itemHrid, {
        ...deps,
        candidatesOf: (type, hrid) =>
            type === actionType
                ? deps.candidatesOf(type, hrid).filter((r) => (r?.winningCatalystHrid || null) === catalystHrid)
                : [],
    });
    return found.routes[0] ?? null;
}

// ---- The Best Items Lookup tab: the same sources, setups and prices, with its own what-if outputs ----

/**
 * A price the lookup can trade at, under the player's profit pricing: the order book's only.
 * @param {string} hrid
 * @param {'buy'|'sell'} side
 * @returns {number|null}
 */
export function bookPrice(hrid, side) {
    return realPrice(hrid, side);
}

/**
 * The shared price reads, for one lookup ({@link makeMarketPricing}).
 * @returns {{askOf: Function, sellOf: Function, containerValue: Function, sellContainerValue: Function}}
 */
export function lookupMarketPricing() {
    return makeMarketPricing();
}

/**
 * The alchemy actions one item can be put through.
 * @param {string} itemHrid
 * @returns {Array<'decompose'|'transmute'|'coinify'>}
 */
export function itemAlchemyActions(itemHrid) {
    return alchemyActionsOf(dataManager.getItemDetails(itemHrid));
}

/**
 * The buyable setups of one action on one source (the tooltip's cached calculator runs).
 * @param {string} actionType
 * @param {string} hrid
 * @returns {Array<Object>}
 */
export function sourceCandidates(actionType, hrid) {
    return liveCandidates(actionType, hrid);
}

/**
 * The buyable setups of one action on the item a lookup is about, its input priced at its buy
 * side when it has one and at its bid otherwise (an item you hold that nobody sells).
 * @param {string} actionType
 * @param {string} hrid
 * @returns {Array<Object>}
 */
export function itemCandidates(actionType, hrid) {
    if (realPrice(hrid, 'buy') !== null) return liveCandidates(actionType, hrid);
    const bid = realPrice(hrid, 'sell');
    return bid === null ? [] : heldCandidates(actionType, hrid, bid);
}

/**
 * Get one lookup's calculator runs done in slices that yield to the page: the target's sources
 * (a bonus drop's ranked first) and the item's own actions. Never reads or writes the tooltip's
 * finished results, whose keys carry the saved keep list and the gold-rate setting.
 * @param {string} targetHrid
 * @param {Object} [options]
 * @param {() => boolean} [options.isCurrent] - False once the caller moved on: the work stops
 * @returns {Promise<{sources: Array<Object>, truncated: boolean, bonusSourceCount: number}|null>} Null when
 *   cancelled
 */
export async function prepareLookup(targetHrid, { isCurrent = () => true } = {}) {
    const epoch = jobEpoch;
    const stale = () => epoch !== jobEpoch || !isCurrent();
    // Off the caller's turn: the input event that asked for it finishes first
    await yieldToPage();
    if (stale()) return null;
    syncStamps();
    if (!lookupSources(targetHrid).ranked) {
        await rankBonusSources(targetHrid, epoch);
        if (stale()) return null;
        syncStamps();
        if (!lookupSources(targetHrid).ranked) {
            // Prices moved during the ranking: rank once more in one go
            const scored = [];
            const rankDeps = makeRankDeps();
            for (const source of bonusSourcesOf(targetHrid)) scoreBonusSource(targetHrid, source, scored, rankDeps);
            bonusRanks.set(targetHrid, topRanked(scored));
        }
    }
    const { truncated } = lookupSources(targetHrid);
    const pending = sourcesToRun(lookupSources(targetHrid).sources);
    for (const actionType of itemAlchemyActions(targetHrid)) {
        if (!candidatesReady(actionType, targetHrid)) pending.push({ sourceHrid: targetHrid, actionType, own: true });
    }
    let sliceStart = Date.now();
    for (const { sourceHrid, actionType, own } of pending) {
        if (own) itemCandidates(actionType, sourceHrid);
        else liveCandidates(actionType, sourceHrid);
        if (Date.now() - sliceStart >= SLICE_MS) {
            await yieldToPage();
            if (stale()) return null;
            sliceStart = Date.now();
        }
    }
    if (stale()) return null;
    // The sources as ranked for this run: a price change landing now would clear the ranking, and
    // a bonus drop would then come back with its base sources only (none, for Alchemy Essence)
    const ranked = lookupSources(targetHrid);
    syncStamps();
    return {
        sources: ranked.sources,
        truncated: ranked.truncated || truncated,
        bonusSourceCount: bonusSourcesOf(targetHrid).length,
    };
}
