/**
 * What a transmute earns when the player keeps retransmuting the outputs that are worth more transmuted again than
 * sold, and sells the rest.
 *
 * A transmute yields other books, and many of those have a transmute table of their own. The plain figure sells every
 * output. This one values each book reachable through the drop tables as V = max(sell value, retransmute value):
 *
 *   sell value S   the after-tax order on the pricing mode's sell side (null when there is no real order)
 *   retransmute T  success x sum(dropRate x count x V of each drop) - catalyst and coin per attempt - the attempt's
 *                  time, charged at the player's gold rate (per held copy: the cost is shared by the bulk multiplier)
 *
 * The books can point at each other, so V is found by iteration from V = S, and a book that drops itself is solved as
 * a continuation, T = (rest - cost) / (1 - success x selfDropRate x count). The tree walk of the decompose chain does
 * not apply: transmuting is cyclic.
 *
 * The figure is the plain figure plus the first attempt's gain from retransmuting. Everything else the plain figure
 * counts (essence and rare drops, tea, the buy price, a self-return credited at the buy price) is left as it is, so
 * the two are the same number when nothing is worth transmuting again, and the first attempt's time stays in the
 * hourly rate rather than being charged at the gold rate as well. Attempts after the first are charged at the gold
 * rate, because their time is not in that rate. They pay for tea, but their bonus drops are not counted.
 *
 * A book with no real sell order is left out of every sum, and the result is then partial (a lower bound).
 *
 * Two hours. {@link retransmuteValue} states its figure per hour of FIRST attempts, with the extra attempts' time
 * charged at the rate it is given. That is no hourly rate to set beside another action's: an hour of first attempts
 * takes `1 + extraHours` hours. {@link retransmuteClockPlan} is the plan and the figure for an hour of the clock, and
 * is what anything that shows, sorts or compares a retransmute per hour reads.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import { alchemyProfitCalculator } from './bundle-bridge.js';
import { getItemPriceInfo } from './market-data.js';
import { calculatePriceAfterTax } from './profit-helpers.js';
import { pricingSignature } from './decompose-chain-value.js';

/** The setting that gates the line in the alchemy panel and the Best Items sort */
export const RETRANSMUTE_SETTING = 'alchemy_retransmute';

/** Your gold per hour (repeated, not imported, from alchemy-instead-of-buying, which would pull its feature graph in) */
export const GOLD_RATE_SETTING = 'actionPanel_craftingPlanGoldPerHour';

/** Most books walked from one item; reaching it marks the result partial */
export const MAX_NODES = 200;
/** Most rounds of the value iteration */
export const MAX_ITERATIONS = 100;
/** Most times {@link retransmuteClockPlan} works a plan out again at a better rate for its time */
export const MAX_RATE_ROUNDS = 20;
/** Largest relative change of any value that counts as settled */
const TOLERANCE = 1e-9;
/** Relative rise of a plan's hourly rate too small to work the plan out again for */
const RATE_TOLERANCE = 1e-6;
/** How long a figure lives even when no price signal clears it (gear, skills and the bag move) */
const CACHE_BUCKET_MS = 60 * 1000;

/** The pricing signature the caches hold figures for */
let cacheSignature = null;
const resultCache = new Map();
const termsCache = new Map();
const bookCache = new Map();
const clockCache = new Map();

/**
 * Forget every memoised figure and per-book term.
 * @returns {void}
 */
export function clearRetransmuteCaches() {
    cacheSignature = null;
    resultCache.clear();
    termsCache.clear();
    bookCache.clear();
    clockCache.clear();
}

/**
 * The gold rate the time cost is charged at.
 * @returns {number} 0 when unset
 */
export function retransmuteGoldRate() {
    return Math.max(0, Number(config.getSetting(GOLD_RATE_SETTING)) || 0);
}

/**
 * The rate one figure is charged at: the caller's when it names one, else the setting. A named rate that is no rate
 * (0, negative, not a finite number) is 0, never the setting.
 * @param {number|null|undefined} given
 * @returns {number} 0 when there is none
 */
function goldRateFor(given) {
    if (given === undefined || given === null) return retransmuteGoldRate();
    return Number.isFinite(given) && given > 0 ? given : 0;
}

/**
 * The after-tax sell value of a book: a real order on the mode's sell side, never a value-map estimate.
 * @param {string} hrid
 * @param {boolean} [bookOnly=false] - Read the order book as the Alchemy Lookup's own prices do (an Iron Cow
 *   character's vendor figure, a custom price and an estimate are no order), so a figure compared with those
 *   prices never counts a book they call unpriced
 * @returns {number|null}
 */
function sellValueOf(hrid, bookOnly = false) {
    const info = getItemPriceInfo(hrid, {
        context: 'profit',
        side: 'sell',
        ...(bookOnly ? { marketQuote: true } : {}),
    });
    if (info.price === null || info.price === undefined || info.estimated) return null;
    if (bookOnly && info.source !== 'book') return null;
    return calculatePriceAfterTax(info.price);
}

/**
 * A book's transmute table, when transmuting it can succeed at all.
 * @param {string} hrid
 * @returns {Array<{itemHrid: string, dropRate: number, minCount: number, maxCount: number}>|null}
 */
function tableOf(hrid) {
    const alchemy = dataManager.getItemDetails(hrid)?.alchemyDetail;
    const table = alchemy?.transmuteDropTable;
    if (!Array.isArray(table) || table.length === 0) return null;
    if (!(alchemy.transmuteSuccessRate > 0)) return null;
    return table;
}

/**
 * Whether an item can be transmuted at all (it has a transmute table and a chance of success): the rule that
 * decides where a Retransmute choice is offered. Static, so it needs no prices or gold rate.
 * @param {string} itemHrid
 * @returns {boolean}
 */
export function canRetransmuteItem(itemHrid) {
    return tableOf(itemHrid) !== null;
}

/**
 * Whether any output of an item's transmute is itself a book that can be transmuted, so a retransmute figure is
 * possible at all (a plain input such as milk has none, and needs no note about the gold rate).
 * @param {string} itemHrid
 * @returns {boolean}
 */
export function hasRetransmutableOutput(itemHrid) {
    return Boolean(tableOf(itemHrid)?.some((drop) => tableOf(drop.itemHrid)));
}

/**
 * What a retransmute figure says on hover: which books are retransmuted, which are sold, which are left out.
 * @param {Object} result - An ok result of {@link retransmuteClockPlan}, or of {@link retransmuteValue} (whose figure is
 *   not per hour of the clock, so that line is left out)
 * @param {{volumeChecked?: boolean}} [options] - `volumeChecked` when the caller bounds the figure by market volume
 * @returns {string} Lines joined by newlines
 */
export function describeRetransmutePolicy(result, { volumeChecked = false } = {}) {
    const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop();
    const names = (action) =>
        result.policy
            .filter((entry) => entry.action === action)
            .map((entry) => nameOf(entry.itemHrid))
            .join(', ');
    const lines = [];
    const again = names('retransmute');
    const sold = names('sell');
    const left = names('unpriced');
    if (again) lines.push(`Retransmuted: ${again}`);
    if (sold) lines.push(`Sold: ${sold}`);
    if (left) lines.push(`Left out, no real sell order: ${left}`);
    // The plan charges its time at the larger of the player's gold rate and what the plan itself earns
    const ownRate = result.goldRate > result.playerGoldRate;
    lines.push(
        `A book is retransmuted when that beats selling it, with each extra attempt's time charged at ` +
            `${ownRate ? 'what this transmute itself earns, more than your gold rate' : 'your gold rate'} ` +
            `(${Math.round(result.goldRate).toLocaleString('en-US')}/hr).`
    );
    if (Number.isFinite(result.clockPerHour)) {
        lines.push("Per hour of the clock: the extra attempts' own time is part of the hour.");
    }
    lines.push(
        'Extra attempts pay for tea but their bonus drops are not counted.' +
            (volumeChecked ? '' : ' Not capped by market volume.')
    );
    if (result.estimated) {
        const estimated = (result.estimatedItems ?? []).map(nameOf).join(', ');
        lines.push(`Includes an estimated price for ${estimated}, counted as the Net Profit figure counts it.`);
    }
    if (result.partial) lines.push('A lower bound: some books are left out of the sums.');
    if (result.nodeCapHit) lines.push(`Stopped after ${MAX_NODES} books.`);
    if (!result.converged) lines.push('The values had not settled after the iteration limit.');
    return lines.join('\n');
}

/**
 * How a plain result was set up, as the arguments the calculator's terms method takes.
 * @param {Object} plain - The calculator's transmute result
 * @param {{useLiveSetup?: boolean, catalystChoice?: string|null}} [setup]
 * @returns {Object}
 */
function setupFor(plain, setup = {}) {
    if (setup.useLiveSetup || setup.catalystChoice) {
        return { useLiveSetup: Boolean(setup.useLiveSetup), catalystChoice: setup.catalystChoice ?? null };
    }
    return { catalystHrid: plain.winningCatalystHrid || null, usesTea: Boolean(plain.winningTeaUsed) };
}

/** The type-specific catalysts of the other alchemy actions: a book is retransmuted under the transmutation one */
const OTHER_ACTION_CATALYSTS = new Set(['/items/catalyst_of_decomposition', '/items/catalyst_of_coinification']);
const TRANSMUTE_CATALYST = '/items/catalyst_of_transmutation';

/**
 * How a book is retransmuted under the setup of the run it came from. A transmute run's catalyst and tea carry over;
 * a decompose or coinify run's type-specific catalyst does not fit a transmute (the calculator would find no such
 * combination), so the transmutation catalyst stands in for it.
 * @param {Object} result - The run's calculator result
 * @returns {Object}
 */
function bookSetupFor(result) {
    const setup = setupFor(result ?? {});
    if (setup.catalystHrid && OTHER_ACTION_CATALYSTS.has(setup.catalystHrid)) {
        return { ...setup, catalystHrid: TRANSMUTE_CATALYST };
    }
    return setup;
}

/**
 * Whether an item has a real order-book ask (the Lookup's own test of a buyable catalyst).
 * @param {string} hrid
 * @returns {boolean}
 */
function hasRealAsk(hrid) {
    const info = getItemPriceInfo(hrid, { context: 'profit', side: 'buy', marketQuote: true });
    return info.price !== null && info.price !== undefined && info.source === 'book';
}

/**
 * The character's alchemy level, which moves every book's success rate.
 * @returns {number}
 */
function alchemyLevel() {
    return dataManager.getSkills?.()?.find((skill) => skill.skillHrid === '/skills/alchemy')?.level ?? 0;
}

/**
 * Per-attempt terms of one book under a setup, memoised per price snapshot and minute.
 * @param {string} hrid
 * @param {Object} setup - Arguments for the calculator's terms method
 * @param {string} setupKey
 * @param {Map<string, Object|null>} [cache] - A what-if call's own, so its terms are never read by another call
 * @returns {Object|null}
 */
function termsOf(hrid, setup, setupKey, cache = termsCache) {
    const key = `${hrid}|${setupKey}|${alchemyLevel()}|${Math.floor(Date.now() / CACHE_BUCKET_MS)}`;
    if (cache.has(key)) return cache.get(key);
    let terms = null;
    try {
        terms = alchemyProfitCalculator()?.calculateTransmuteAttemptTerms?.(hrid, setup) ?? null;
    } catch (error) {
        console.error('[RetransmuteValue] Could not read the attempt terms:', error);
    }
    cache.set(key, terms);
    return terms;
}

/**
 * Value every book reachable from a transmute's outputs, and what the first attempt gains from retransmuting.
 *
 * @param {Object} plain - The calculator's transmute result being compared with (its `requirementCosts[0].price` is
 *   the buy price, `actionsPerHour` and `netProfitPerAttempt` the first attempt's)
 * @param {Object} [setup] - `{useLiveSetup, catalystChoice}` when the plain result was a live or what-if one;
 *   otherwise the setup is the plain result's winning catalyst and tea
 * @param {{maxNodes?: number, goldRate?: number|null, actionContext?: Object|null, sellSide?: string}} [options] - `goldRate` is used
 *   instead of the setting (undefined or null: the setting; 0, negative or NaN: no gold rate). `actionContext`
 *   (`{equipment, drinks, skills?, fixedTeaSelection?}`, as the calculators take it) is the what-if setup `plain` was
 *   worked out under, so the later attempts run in it too; such a call reads and fills no shared cache. `sellSide`
 *   names the side the books are sold on when the caller forces one (`withProfitPricingMode`): the cache signature reads
 *   the player's setting and cannot see it. The buy side must be the player's own, since attempt terms are shared
 * @returns {Object} `{status}` is `'ok'`, `'noGoldRate'` or `'noFigure'` (with `reason`). An ok result carries
 *   `adjustedPerHour`, which is per hour of FIRST attempts, the extra attempts' time charged at `goldRate` and not
 *   added to the hour: never set it beside another action's hourly figure (that is `clockPerHour` of
 *   {@link retransmuteClockPlan}), `plainPerHour`, `differs` (some output is worth retransmuting and the figure rose),
 *   `partial` and `partialItems`, `converged`, `nodeCapHit`, `goldRate` (the rate used), `actionContextApplied`
 *   (true, and only present, when `options.actionContext` was given) and `policy`, one
 *   `{itemHrid, action: 'sell'|'retransmute'|'unpriced', sellValue, retransmuteValue}` per book reached, plus
 *   `sells` (units sold per hour of first attempts, bonus drops left out), `extraHours` (the time the extra
 *   attempts take in that hour), `extraAttempts` (`{itemHrid, attemptsPerHour, successRate}` per retransmuted book,
 *   attempts meaning actions, not copies), `extraCatalysts` (`{itemHrid, units}` they use up) and `returnsRetransmuted`
 *   (returned copies of the input go round as books instead of being used as input again)
 */
export function retransmuteValue(plain, setup = {}, options = {}) {
    const run = prepareRun(plain, setup, options);
    if (run.answer) return run.answer;
    if (run.key !== null && resultCache.has(run.key)) return resultCache.get(run.key);
    const result = run.solveAt(run.goldRate);
    if (run.key !== null) resultCache.set(run.key, result);
    return result;
}

/**
 * The retransmuting plan that earns the most per hour of the clock, and what it earns.
 *
 * What goes back in depends on what the extra attempts' time is worth. At the gold rate alone it is too eager where the
 * transmute itself pays more: an hour spent retransmuting is then an hour not spent on first attempts. So the time is
 * charged at the larger of the gold rate and the plan's own clock rate, found by working the plan out again at the rate
 * the last one earned. It cannot swing back and forth: the plan solved at a rate has the largest
 * `clock earnings - rate x hours` of all, so while any plan earns more than the rate, this one does too, and the rate
 * only rises. There are finitely many plans, so it settles in a few rounds; starting at the plain figure it is never
 * below it. Not settled within {@link MAX_RATE_ROUNDS}, the best plan met stands. A gold rate above what any plan earns
 * stays the charge.
 *
 * The figure is a rate only while another first attempt can always be started. Where the input runs out, the time is
 * worth less and a little more would be worth retransmuting: the plan then understates, never overstates.
 *
 * Every field comes from one plan, so its sales, its extra attempts and its figure always agree.
 *
 * @param {Object} plain - As {@link retransmuteValue} takes it
 * @param {Object} [setup]
 * @param {{maxNodes?: number, goldRate?: number|null, actionContext?: Object|null, sellSide?: string}} [options]
 * @returns {Object} The statuses of {@link retransmuteValue}. An ok result has all of its fields, worked out at the rate
 *   the time was charged at (so `goldRate` is that rate and `adjustedPerHour` belongs to it), plus:
 *   - `clockPerHour`: coins per hour of the clock, `(adjustedPerHour + goldRate x extraHours) / (1 + extraHours)`
 *   - `clockPerAction`: the same per transmute, the extra attempts counted as transmutes too
 *   - `playerGoldRate`: the gold rate given or set
 *   `differs` is true only when `clockPerHour` is above `plainPerHour`: otherwise the plain transmute is the answer
 */
export function retransmuteClockPlan(plain, setup = {}, options = {}) {
    const run = prepareRun(plain, setup, options);
    if (run.answer) return run.answer;
    if (run.key !== null && clockCache.has(run.key)) return clockCache.get(run.key);
    const result = solveClockPlan(plain, run);
    if (run.key !== null) clockCache.set(run.key, result);
    return result;
}

/**
 * The rounds of {@link retransmuteClockPlan}, uncached.
 * @param {Object} plain
 * @param {{goldRate: number, solveAt: (rate: number) => Object}} run - From {@link prepareRun}
 * @returns {Object}
 */
function solveClockPlan(plain, { goldRate, solveAt }) {
    const clockOf = (plan) => (plan.adjustedPerHour + plan.goldRate * plan.extraHours) / (1 + plan.extraHours);
    // Selling every output already earns the plain figure, so the time is never worth less than that
    let rate = Number.isFinite(plain.profitPerHour) ? Math.max(goldRate, plain.profitPerHour) : goldRate;
    let best = null;
    let bestPerHour = -Infinity;
    for (let round = 0; round < MAX_RATE_ROUNDS; round += 1) {
        const plan = solveAt(rate);
        if (plan.status !== 'ok') {
            // The first round's answer is the answer; a later one that has none leaves the plan before it
            if (!best) return plan;
            break;
        }
        const perHour = clockOf(plan);
        const slack = Math.abs(perHour) * RATE_TOLERANCE;
        // The same plan met again at the rate it earns is the one to describe
        if (!best || perHour >= bestPerHour - slack) {
            best = plan;
            bestPerHour = perHour;
        }
        const next = Math.max(goldRate, perHour);
        if (!(next > rate + slack)) break;
        rate = next;
    }
    const attempts = best.extraAttempts.reduce((sum, extra) => sum + extra.attemptsPerHour, plain.actionsPerHour);
    const margin = Math.max(Math.abs(best.plainPerHour), 1) * RATE_TOLERANCE;
    return {
        ...best,
        differs: best.differs && bestPerHour > best.plainPerHour + margin,
        clockPerHour: bestPerHour,
        clockPerAction: (bestPerHour * (1 + best.extraHours)) / attempts,
        playerGoldRate: goldRate,
    };
}

/**
 * What {@link retransmuteValue} and {@link retransmuteClockPlan} both need: the checks, the setup, the key the answer is
 * cached on, and the plan at a given rate for the extra attempts' time.
 * @param {Object} plain
 * @param {Object} setup
 * @param {Object} options
 * @returns {{answer: Object}|{goldRate: number, key: string|null, solveAt: (rate: number) => Object}} `answer` when there
 *   is no figure; `key` is null for a call no cache may hold
 */
function prepareRun(plain, setup, options) {
    const noFigure = (reason) => ({ answer: { status: 'noFigure', reason } });
    const goldRate = goldRateFor(options.goldRate);
    if (goldRate <= 0) return { answer: { status: 'noGoldRate' } };
    if (!plain || plain.actionType !== 'transmute') {
        return noFigure('no transmute');
    }
    if (plain.enhancementLevel > 0) return noFigure('enhanced input');
    const rootHrid = plain.itemHrid;
    const rootTable = tableOf(rootHrid);
    const buyPrice = plain.requirementCosts?.[0]?.price;
    const bulk = plain.requirementCosts?.[0]?.count || 1;
    if (!rootTable || !(buyPrice >= 0) || !(plain.actionsPerHour > 0)) {
        return noFigure('no transmute table or price');
    }

    const signature = pricingSignature();
    if (signature !== cacheSignature) {
        clearRetransmuteCaches();
        cacheSignature = signature;
    }
    const calcSetup = setupFor(plain, setup);
    // Everything of the plain result that a book's success rate and speed depend on: the slotted catalyst and
    // drinks, the character's efficiency, and the root's own success and attempt rate (which move with gear and
    // level), so a swapped catalyst or tea never serves another book's terms from the old setup
    const setupKey = JSON.stringify([
        calcSetup,
        plain.catalystCost?.itemHrid ?? plain.winningCatalystHrid ?? null,
        Boolean(plain.winningTeaUsed),
        (plain.consumableCosts ?? []).map((cost) => cost?.itemHrid).filter(Boolean),
        plain.efficiency ?? null,
        plain.successRate,
        plain.actionsPerHour,
    ]);
    const maxNodes = options.maxNodes ?? MAX_NODES;
    const root = { rootHrid, rootTable, buyPrice, bulk, maxNodes };
    const actionContext = options.actionContext ?? null;
    if (options.sellCaps) {
        // Capped prices are no key of the shared clock cache, so this answer is worked out and not kept
        const capped = { ...root, sellCaps: options.sellCaps };
        return { goldRate, key: null, solveAt: (rate) => work(plain, calcSetup, setupKey, rate, capped) };
    }
    if (actionContext) {
        // A context holds Maps and talisman bonuses that no key here stands for, so its terms live for this call only.
        // Added to the setup after `setupKey` is built, which would stringify those Maps as empty
        const whatIf = { ...calcSetup, actionContext };
        const cache = new Map();
        const solveAt = (rate) => {
            const answer = work(plain, whatIf, setupKey, rate, { ...root, cache });
            return answer.status === 'ok' ? { ...answer, actionContextApplied: true } : answer;
        };
        return { goldRate, key: null, solveAt };
    }
    const key = [
        rootHrid,
        goldRate,
        setupKey,
        alchemyLevel(),
        buyPrice,
        plain.actionsPerHour,
        plain.successRate,
        plain.profitPerHour,
        (plain.estimatedOutputs ?? []).join(','),
        plain.netProfitPerAttempt,
        maxNodes,
        options.sellSide ?? '',
        Math.floor(Date.now() / CACHE_BUCKET_MS),
    ].join('|');
    return { goldRate, key, solveAt: (rate) => work(plain, calcSetup, setupKey, rate, root) };
}

/** The parts of a run's efficiency that do not depend on the level of the item it was run on */
const LEVEL_FREE_PARTS = [
    'houseEfficiency',
    'equipmentEfficiency',
    'teaEfficiency',
    'communityEfficiency',
    'achievementEfficiency',
    'personalEfficiency',
    'guildEfficiency',
    'effectiveLevel',
    'actionLevelBonus',
];

/**
 * What a run says about the character's speed and efficiency, without the item it was run on: every input of its
 * attempts per hour except the item's level. Two sources of different levels under one setup give the same key, so
 * the books they share are worked out once; any change of gear, drinks or level that moves an attempt rate moves it.
 * @param {Object} result - A calculator result
 * @returns {Array} The run's own rates when it carries no efficiency parts to read
 */
export function runRateKey(result) {
    const parts = result?.efficiencyBreakdown;
    if (!parts || LEVEL_FREE_PARTS.some((part) => !Number.isFinite(parts[part]))) {
        return [result?.efficiency ?? null, result?.actionsPerHour ?? null];
    }
    return [result.actionTime ?? null, ...LEVEL_FREE_PARTS.map((part) => parts[part])];
}

/**
 * The setup a book is retransmuted under for one run, and the key its terms are cached on. Also settles the cache
 * signature. Null when the stand-in catalyst has no real ask.
 * @param {Object} result - The run's calculator result
 * @returns {{calcSetup: Object, setupKey: string}|null}
 */
function bookSetupKey(result) {
    const signature = pricingSignature();
    if (signature !== cacheSignature) {
        clearRetransmuteCaches();
        cacheSignature = signature;
    }
    const calcSetup = bookSetupFor(result);
    // A stand-in catalyst is held to the Lookup's own rule for a setup's catalyst: a real order-book ask, never a
    // custom or Iron Cow price. Without one the book has no terms, so no figure (the button is hidden)
    if (calcSetup.catalystHrid !== (result?.winningCatalystHrid ?? null) && !hasRealAsk(calcSetup.catalystHrid)) {
        return null;
    }
    // The terms of a book depend on the catalyst and drinks it runs under and on the character (gear, drinks and
    // level move every success rate and speed): the run's speed and efficiency parts and the buff state stand for
    // them, so a gear change inside the minute is not served the old terms. Never the root's own success rate, so
    // one set of terms is shared by every source that uses the same setup
    const setupKey = JSON.stringify([
        calcSetup,
        (result?.consumableCosts ?? []).map((cost) => cost?.itemHrid).filter(Boolean),
        runRateKey(result),
        dataManager.getBuffStateVersion?.() ?? null,
    ]);
    return { calcSetup, setupKey };
}

/**
 * Work out, in slices that yield to the page, the per-attempt terms of every book a lookup's outputs reach, so the
 * synchronous {@link retransmuteBookValue} that follows only does arithmetic. The terms are the only costly part
 * (one calculator run per book and setup); this fills the caches `retransmuteBookValue` reads, the terms and then
 * each book's figure.
 * @param {string[]} hrids - Output items to warm (those without a transmute table are skipped)
 * @param {Object} result - The run's calculator result (its setup)
 * @param {Object} options
 * @param {number} options.goldRate - The caller's gold rate; nothing is done at 0
 * @param {() => Promise<void>} options.yieldFn - Gives the page a turn
 * @param {() => boolean} [options.isCurrent] - False once the caller moved on: the work stops at the next slice
 * @param {number} [options.sliceMs=8] - Longest stretch of work between yields
 * @param {number} [options.maxNodes]
 * @returns {Promise<boolean>} False when stopped because the caller moved on
 */
export async function warmBookTerms(hrids, result, options) {
    const { goldRate, yieldFn, isCurrent = () => true, sliceMs = 8, maxNodes = MAX_NODES } = options;
    if (!(Number(goldRate) > 0)) return true;
    const setup = bookSetupKey(result);
    if (!setup) return true;
    const seen = new Set();
    const queue = hrids.filter((hrid) => tableOf(hrid));
    let sliceStart = Date.now();
    while (queue.length > 0) {
        const hrid = queue.shift();
        if (seen.has(hrid)) continue;
        if (seen.size >= maxNodes) break;
        seen.add(hrid);
        const table = tableOf(hrid);
        if (sellValueOf(hrid, true) === null || !table) continue;
        termsOf(hrid, setup.calcSetup, setup.setupKey);
        for (const drop of table) queue.push(drop.itemHrid);
        if (Date.now() - sliceStart >= sliceMs) {
            await yieldFn();
            if (!isCurrent()) return false;
            sliceStart = Date.now();
        }
    }
    // The terms are all in: solving each book is arithmetic. Fill the figure cache too, so a row that only reads
    // what has been worked out (`cachedOnly`) finds its book
    for (const hrid of hrids) {
        if (!tableOf(hrid)) continue;
        retransmuteBookValue(hrid, result, { goldRate, maxNodes });
        if (Date.now() - sliceStart >= sliceMs) {
            await yieldFn();
            if (!isCurrent()) return false;
            sliceStart = Date.now();
        }
    }
    return isCurrent();
}

/**
 * What one more transmute of a single book is worth, for a caller that holds a book's value apart from any root (the
 * Alchemy Lookup's Retransmute choice). The book is solved inside its whole drop graph, so a cycle (A drops B, B drops
 * A), a self-drop and a deep chain are valued as {@link retransmuteValue} values them.
 *
 * `retransmute` is T, the value of one more attempt on the book with each of its outputs at V = max(sell, T): the
 * forced figure, which can sit below `sell` (retransmuting loses). `value` is V itself.
 *
 * The gold rate is the caller's, never read from the setting: the Lookup has its own override. Every figure is
 * charged at it and the caches are keyed on it. Sell values come from real order-book prices only, the Lookup's own
 * reading of a price, so a book the Lookup calls unpriced is left out here too (and the figure marked partial).
 *
 * @param {string} hrid - A base item (enhancement level 0)
 * @param {Object} result - The calculator result the book was an output of; only its winning catalyst and tea matter
 *   (the setup the book would be retransmuted under)
 * @param {{goldRate: number, maxNodes?: number}} options
 * @returns {{sell: number, retransmute: number, value: number, hours: number, partial: boolean,
 *   partialItems: string[], nodeCapHit: boolean, sells: Array<Object>, extraCatalysts: Array<Object>}|null} `sells` and
 *   `extraCatalysts` are what one copy ends up selling and using up, as {@link salesFlow} counts them; `hours` is the time that attempt and every one after it take per
 *   copy, which `retransmute` is charged for at the gold rate. Null when there is no figure: gold rate 0, no table, no
 *   real sell order for the book, terms that cannot be priced, a self-drop that never ends, or values that did not settle. `partial` marks a
 *   lower bound (some book of the chain has no real sell order, or the walk hit the node cap)
 */
export function retransmuteBookValue(hrid, result, options = {}) {
    const goldRate = Number(options.goldRate);
    if (!(goldRate > 0) || !hrid || !tableOf(hrid)) return null;
    const setup = bookSetupKey(result);
    if (!setup) return null;
    const { calcSetup, setupKey } = setup;
    const maxNodes = options.maxNodes ?? MAX_NODES;
    const key = [hrid, goldRate, setupKey, alchemyLevel(), maxNodes, Math.floor(Date.now() / CACHE_BUCKET_MS)].join(
        '|'
    );
    if (bookCache.has(key)) return bookCache.get(key);
    // A caller that only asks what has been worked out (a row that cannot use the figure) never solves here
    if (options.cachedOnly) return null;

    const solved = solveBooks({
        seeds: [hrid],
        rootOutputHrids: new Set(),
        estimatedByPlain: new Set(),
        calcSetup,
        setupKey,
        goldRate,
        maxNodes,
        bookOnly: true,
    });
    const node = solved.nodes.get(hrid);
    let figure = null;
    if (
        solved.converged &&
        node &&
        node.sell !== null &&
        node.terms &&
        node.retransmuteValue !== null &&
        Number.isFinite(node.retransmuteValue)
    ) {
        // One forced attempt, every output (a self-return too) at its settled value V: not the self-drop
        // continuation `node.retransmuteValue` solves, which retransmutes each returned copy again even where selling
        // it pays more
        const { successRate, actionsPerHour, catalystCostPerAttempt, coinCost, teaCostPerAttempt, bulkMultiplier } =
            node.terms;
        const cost =
            ((catalystCostPerAttempt || 0) +
                (coinCost || 0) +
                (teaCostPerAttempt || 0) +
                (actionsPerHour > 0 ? goldRate / actionsPerHour : 0)) /
            (bulkMultiplier || 1);
        let returned = 0;
        for (const drop of node.table) {
            const out = solved.nodes.get(drop.itemHrid);
            if (!out || out.value === null) continue;
            returned += drop.dropRate * ((drop.minCount + drop.maxCount) / 2) * out.value;
        }
        const flow = salesFlow(solved.nodes, hrid, node.table, true, successRate);
        figure = {
            sell: node.sell,
            sells: flow.sells,
            // The attempt on this copy itself, then those on what it makes
            extraCatalysts: [
                ...(node.terms.catalystHrid && node.terms.catalystUnitsPerAttempt > 0
                    ? [
                          {
                              itemHrid: node.terms.catalystHrid,
                              units: node.terms.catalystUnitsPerAttempt / (bulkMultiplier || 1),
                          },
                      ]
                    : []),
                ...flow.extraCatalysts,
            ],
            retransmute: successRate * returned - cost,
            value: node.value,
            hours: (actionsPerHour > 0 ? 1 / actionsPerHour / (bulkMultiplier || 1) : 0) + flow.extraHours,
            partial: solved.partialItems.size > 0 || solved.nodeCapHit,
            partialItems: [...solved.partialItems],
            nodeCapHit: solved.nodeCapHit,
        };
    }
    bookCache.set(key, figure);
    return figure;
}

/**
 * The walk and the iteration shared by {@link retransmuteValue} and {@link retransmuteBookValue}: every book
 * reachable from the seeds through the drop tables, each valued as V = max(sell, retransmute), uncached.
 * @param {Object} args
 * @param {string[]} args.seeds - Where the walk starts (a root's outputs, or the one book being valued)
 * @param {Set<string>} args.rootOutputHrids - Outputs of a root the plain figure counts (empty for one book)
 * @param {Set<string>} args.estimatedByPlain - Root outputs the plain figure counts at an estimate
 * @param {Object} args.calcSetup
 * @param {string} args.setupKey
 * @param {number} args.goldRate
 * @param {number} args.maxNodes
 * @param {boolean} [args.bookOnly=false] - Sell values from real orders only ({@link sellValueOf})
 * @param {Map<string, Object|null>} [args.cache] - Where terms are memoised; the shared cache when left out
 * @returns {{nodes: Map<string, Object>, partialItems: Set<string>, estimatedItems: Set<string>,
 *   nodeCapHit: boolean, converged: boolean}}
 */
function solveBooks({
    seeds,
    rootOutputHrids,
    estimatedByPlain,
    calcSetup,
    setupKey,
    goldRate,
    maxNodes,
    bookOnly,
    cache,
    sellCaps,
}) {
    // Every book reachable through the drop tables, breadth first, up to the cap
    const nodes = new Map();
    const partialItems = new Set();
    const estimatedItems = new Set();
    let nodeCapHit = false;
    const queue = [...seeds];
    while (queue.length > 0) {
        const hrid = queue.shift();
        if (nodes.has(hrid)) continue;
        if (nodes.size >= maxNodes) {
            nodeCapHit = true;
            partialItems.add(hrid);
            continue;
        }
        const table = tableOf(hrid);
        let sell = sellValueOf(hrid, bookOnly);
        const cap = sellCaps?.get(hrid);
        if (sell !== null && cap > 0) sell = Math.min(sell, calculatePriceAfterTax(cap));
        const node = { hrid, table, sell, terms: null, value: sell, retransmute: false, retransmuteValue: null };
        nodes.set(hrid, node);
        // A book with no price cannot be sold, and one with neither price nor table is nothing to value
        if (sell === null) {
            // A root output the plain figure counts at an estimate is not missing from it: the figure keeps that
            // revenue, so it is flagged estimated, where a book the plain figure also lacks is a real gap
            if (rootOutputHrids.has(hrid) && estimatedByPlain.has(hrid)) estimatedItems.add(hrid);
            else partialItems.add(hrid);
            continue;
        }
        if (table) {
            node.terms = termsOf(hrid, calcSetup, setupKey, cache);
            // A table that cannot be run here (an unpriced catalyst) leaves the book at its sell value, partly known
            if (!node.terms) partialItems.add(hrid);
            else for (const drop of table) queue.push(drop.itemHrid);
        }
    }

    const priced = [...nodes.values()].filter((node) => node.sell !== null);

    // The value of a drop table's contents, leaving out the book being valued itself and any left-out book
    const restOf = (node) => {
        let rest = 0;
        let self = 0;
        for (const drop of node.table) {
            const other = nodes.get(drop.itemHrid);
            if (!other || other.value === null) continue;
            const count = (drop.minCount + drop.maxCount) / 2;
            if (drop.itemHrid === node.hrid) self += drop.dropRate * count;
            else rest += drop.dropRate * count * other.value;
        }
        return { rest, self };
    };
    const runners = priced.filter((node) => node.table && node.terms);
    // Value one copy's retransmute: the cost of an attempt is shared by the copies it consumes
    const retransmuteOf = (node) => {
        const { successRate, actionsPerHour, catalystCostPerAttempt, coinCost, teaCostPerAttempt, bulkMultiplier } =
            node.terms;
        const timeCost = actionsPerHour > 0 ? goldRate / actionsPerHour : 0;
        const cost = (catalystCostPerAttempt + coinCost + (teaCostPerAttempt || 0) + timeCost) / (bulkMultiplier || 1);
        const { rest, self } = restOf(node);
        const q = successRate * self;
        if (q >= 1) return null;
        return (successRate * rest - cost) / (1 - q);
    };

    let converged = runners.length === 0;
    for (let round = 0; round < MAX_ITERATIONS && !converged; round += 1) {
        let change = 0;
        for (const node of runners) {
            const t = retransmuteOf(node);
            node.retransmuteValue = t;
            const next = t !== null && t > node.sell ? t : node.sell;
            node.retransmute = next !== node.sell;
            const scale = Math.max(Math.abs(next), Math.abs(node.value), 1);
            change = Math.max(change, Math.abs(next - node.value) / scale);
            node.value = next;
        }
        converged = change < TOLERANCE;
    }
    return { nodes, partialItems, estimatedItems, nodeCapHit, converged };
}

/** Most passes of the sales flow; each pass moves every retransmuted copy one attempt on */
const MAX_FLOW_PASSES = 1000;

/**
 * What the retransmuting plan ends up selling, and the time its extra attempts take, per hour of first attempts. The
 * copies of a retransmuted book go through its own table again (a returned copy included) until they reach a book that
 * is sold. Bonus drops are the caller's to add.
 * @param {Map<string, Object>} nodes - The solved books
 * @param {string} rootHrid
 * @param {Array} rootTable
 * @param {boolean} rootLifted - Returned copies of the input are transmuted on as a book, not credited as input
 * @param {number} successesPerHour - Successful first attempts an hour, times the bulk multiplier
 * @returns {{sells: Array<{itemHrid: string, unitsPerHour: number, sellValue: number|null}>, extraHours: number,
 *   extraAttempts: Array<{itemHrid: string, attemptsPerHour: number, successRate: number}>,
 *   extraCatalysts: Array<{itemHrid: string, units: number}>}}
 *   `sellValue` is one copy's after-tax price, null for a first-attempt output the figure counts at an estimate
 */
function salesFlow(nodes, rootHrid, rootTable, rootLifted, successesPerHour) {
    const sold = new Map();
    const add = (map, hrid, units) => map.set(hrid, (map.get(hrid) || 0) + units);
    let moving = new Map();
    for (const drop of rootTable) {
        if (drop.itemHrid === rootHrid && !rootLifted) continue;
        add(moving, drop.itemHrid, drop.dropRate * ((drop.minCount + drop.maxCount) / 2) * successesPerHour);
    }
    let started = 0;
    for (const units of moving.values()) started += units;
    let extraHours = 0;
    const catalysts = new Map();
    const tried = new Map();
    for (let pass = 0; pass < MAX_FLOW_PASSES && moving.size > 0; pass += 1) {
        const next = new Map();
        let left = 0;
        for (const [hrid, units] of moving) {
            const node = nodes.get(hrid);
            if (!node?.retransmute) {
                // A book met only further down with no price earned nothing in the figure, so it bounds nothing
                if (pass === 0 || (node && node.sell !== null)) add(sold, hrid, units);
                continue;
            }
            const { successRate, actionsPerHour, bulkMultiplier, catalystHrid, catalystUnitsPerAttempt } = node.terms;
            const attempts = units / (bulkMultiplier || 1);
            if (actionsPerHour > 0) extraHours += attempts / actionsPerHour;
            add(tried, hrid, attempts);
            if (catalystHrid && catalystUnitsPerAttempt > 0) {
                add(catalysts, catalystHrid, attempts * catalystUnitsPerAttempt);
            }
            for (const drop of node.table) {
                const made = units * successRate * drop.dropRate * ((drop.minCount + drop.maxCount) / 2);
                add(next, drop.itemHrid, made);
                left += made;
            }
        }
        moving = left > started * TOLERANCE ? next : new Map();
    }
    const sells = [...sold].map(([itemHrid, unitsPerHour]) => ({
        itemHrid,
        unitsPerHour,
        sellValue: nodes.get(itemHrid)?.sell ?? null,
    }));
    const extraCatalysts = [...catalysts].map(([itemHrid, units]) => ({ itemHrid, units }));
    const extraAttempts = [...tried].map(([itemHrid, attemptsPerHour]) => ({
        itemHrid,
        attemptsPerHour,
        successRate: nodes.get(itemHrid).terms.successRate,
    }));
    return { sells, extraHours, extraAttempts, extraCatalysts };
}

/**
 * The walk and the iteration of {@link retransmuteValue}, uncached.
 * @param {Object} plain
 * @param {Object} calcSetup
 * @param {string} setupKey
 * @param {number} goldRate
 * @param {{rootHrid: string, rootTable: Array, buyPrice: number, bulk: number, maxNodes: number,
 *   cache?: Map<string, Object|null>}} root
 * @returns {Object}
 */
function work(
    plain,
    calcSetup,
    setupKey,
    goldRate,
    { rootHrid, rootTable, buyPrice, bulk, maxNodes, cache, sellCaps }
) {
    const solved = solveBooks({
        sellCaps,
        seeds: rootTable.map((drop) => drop.itemHrid),
        rootOutputHrids: new Set(rootTable.map((drop) => drop.itemHrid)),
        estimatedByPlain: new Set(Array.isArray(plain.estimatedOutputs) ? plain.estimatedOutputs : []),
        calcSetup,
        setupKey,
        goldRate,
        maxNodes,
        cache,
    });
    const { nodes, partialItems, estimatedItems, nodeCapHit, converged } = solved;
    const rootOutputs = rootTable.map((drop) => nodes.get(drop.itemHrid)).filter(Boolean);
    if (!rootOutputs.some((node) => node.sell !== null)) {
        return { status: 'noFigure', reason: 'every output is unpriced', partial: true };
    }
    // A cycle whose books each return more than they cost grows without bound; its "value" is no figure
    if (!converged) return { status: 'noFigure', reason: 'did not settle', partial: true };

    // The first attempt's gain over what the plain figure already counts, per attempt: each other output at its
    // value less its sell value, and a self-return at its value above the buy price the plain figure credits
    const { successRate: rootSuccess } = plain;
    let gain = 0;
    let improves = false;
    let rootLifted = false;
    for (const drop of rootTable) {
        const node = nodes.get(drop.itemHrid);
        if (!node || node.sell === null) continue;
        const count = (drop.minCount + drop.maxCount) / 2;
        const base = drop.itemHrid === rootHrid ? buyPrice : node.sell;
        const lift = node.value - base;
        if (lift > 0 && node.retransmute) {
            gain += drop.dropRate * count * lift;
            improves = true;
            if (drop.itemHrid === rootHrid) rootLifted = true;
        }
    }
    gain *= rootSuccess * bulk;

    const adjustedPerHour = plain.profitPerHour + gain * plain.actionsPerHour;
    const policy = [...nodes.values()].map((node) => ({
        itemHrid: node.hrid,
        action: node.sell === null ? 'unpriced' : node.retransmute ? 'retransmute' : 'sell',
        sellValue: node.sell,
        retransmuteValue: node.retransmuteValue,
    }));
    return {
        status: 'ok',
        adjustedPerHour,
        plainPerHour: plain.profitPerHour,
        differs: improves,
        ...salesFlow(nodes, rootHrid, rootTable, rootLifted, rootSuccess * bulk * plain.actionsPerHour),
        returnsRetransmuted: rootLifted,
        partial: partialItems.size > 0,
        partialItems: [...partialItems],
        // Root outputs with only an estimated price: the plain figure counts them, so this figure does too
        estimated: estimatedItems.size > 0,
        estimatedItems: [...estimatedItems],
        converged,
        nodeCapHit,
        goldRate,
        policy,
    };
}

/**
 * What a whole retransmuting plan sells per clock hour: the hour of first attempts and the extra attempts' own time.
 * @param {Object} profitData - The plain transmute result the plan was worked out from
 * @param {Object|null} plan - An ok result of {@link retransmuteValue} or {@link retransmuteClockPlan}
 * @returns {Array<{itemHrid: string, name: string|null, unitsPerHour: number, revenuePerHour: number}>|null} Null
 *   without a plan: what then sells is the plain result's own list (`sellsFromProfitData`, liquidity-cap.js).
 *   `unitsPerHour` is per clock hour; `revenuePerHour` is per hour of first attempts, the hour `adjustedPerHour` is
 *   stated for, so a caller setting it beside `clockPerHour` divides it by `1 + extraHours`
 */
export function retransmutePlanSells(profitData, plan) {
    if (!plan?.sells) return null;
    const { sells, extraHours } = plan;
    const sold = new Map(sells.map((sale) => [sale.itemHrid, { ...sale }]));
    for (const drop of profitData?.dropRevenues || []) {
        const sale = sold.get(drop.itemHrid);
        if (drop.isEssence || drop.isRare) {
            // Essence and rare finds come from the first attempts alone, as the figure counts them
            if (!(drop.dropsPerHour > 0)) continue;
            const unitsPerHour = (sale?.unitsPerHour || 0) + drop.dropsPerHour;
            const earned = (sale?.unitsPerHour || 0) * (sale?.sellValue || 0) + drop.revenuePerHour;
            sold.set(drop.itemHrid, { itemHrid: drop.itemHrid, unitsPerHour, sellValue: earned / unitsPerHour });
        } else if (sale && sale.sellValue === null && drop.dropsPerHour > 0) {
            // Sold at an estimate: what the plain figure, and so this one, counts a copy at
            sale.sellValue = drop.revenuePerHour / drop.dropsPerHour;
        }
    }
    const hours = 1 + extraHours;
    return [...sold.values()].map(({ itemHrid, unitsPerHour, sellValue }) => ({
        itemHrid,
        name: dataManager.getItemDetails(itemHrid)?.name || null,
        unitsPerHour: unitsPerHour / hours,
        revenuePerHour: unitsPerHour * (sellValue || 0),
    }));
}
