/**
 * Loot Log Statistics Module
 * Adds total value, average time, and daily output statistics to loot logs
 * Port of Edible Tools loot tracker feature, integrated into Toolasha architecture
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import { getItemPrices, getItemPriceInfo, getPricingMode, onProfitPriceInputsChange } from '../../utils/market-data.js';
import { isUntradableCape } from '../../utils/untradable-cape.js';
import { priceInputWithRefinementFallback } from '../../utils/refined-item-cost.js';
import { getUntradableCapeValue } from '../enhancement/untradable-cape-value.js';
import { priceMaterial } from '../../utils/enhancement-input-pricing.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { toCsv, csvFilename, downloadCsv } from '../../utils/csv-export.js';
import { formatLargeNumber, numberFormatter, formatDateTime, timeReadable } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { MARKET_TAX, GATHERING_TYPES, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { getActionEfficiencyContext } from '../../utils/efficiency.js';
import { processingConversions, expectedProcessedItemsWithAbundance } from '../../utils/gathering-processing.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { signedPercent } from '../../utils/overlay-format.js';
import {
    fillChatOrCopy,
    describeChatFill,
    chatBudgetBytes,
    CHAT_MAX_BYTES,
    utf8Length,
    trimToFit,
} from '../../utils/chat-fill.js';
import { showToast } from '../../utils/toast.js';
import {
    buildGatheringSession,
    gatheringLootValue,
    gatheringSessionLuck,
    describeRunLuck,
} from '../../utils/gathering-drop-model.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import lootLogHistory from './loot-log-history.js';
import { resolveCurrencyValue, isCurrencyValueGuessed } from './loot-log-currency.js';
import { describeChestValue, markedPair, sideMinimums, valueMark } from '../../utils/chest-value-minimum.js';
import { EXCLUDED_XP_SKILL_HRID, getEntryDurationMs, lootEntryIdentity } from './loot-log-analytics.js';
import {
    reconstructEnhancingRun,
    computeEnhancingSummary,
    mergeEnhancingSummaries,
    computeProfitRate,
} from './enhancing-loot-summary.js';
import { enhancementCalculator, enhancementConfig, loadoutSnapshot } from '../../utils/bundle-bridge.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { getCheapestProtectionPrice } from '../enhancement/tooltip-enhancement.js';
import { readAlchemyRun } from './loot-log-alchemy.js';
import { resolveActionContext, withSharedActionContexts } from '../../utils/action-context.js';
import { upgradeStackLevel } from '../../utils/item-hash.js';
import { getDrinkConcentration, parseArtisanBonus } from '../../utils/tea-parser.js';
import { calculateDrinksPerHour } from '../../utils/profit-helpers.js';
import { dungeonEntryKey } from '../../utils/dungeon-key-forecast.js';
import { describeKeyCost, resolveKeyPricing, KEY_PRICING_SETTING } from '../../utils/key-cost.js';
import combatStatsDataCollector from '../combat-stats/combat-stats-data-collector.js';
import { loadSessionsWithStatus, sessionsRevision } from '../combat-stats/combat-session-history.js';
import { matchFights, fightConsumption, entryKeysSpent } from './loot-log-running-costs.js';
import { SKILLING_SPECIAL_STATS, talismanStat, drinkEffectConcentration } from '../../utils/talisman-bonuses.js';

/**
 * Why the protection figures on an enhancing run are not measurements.
 *
 * The loot log records what came out, not what the protect-from box was set to,
 * so the summary assumes the cost-optimal choice and counts protections off the
 * parity of the drops at that level. Both the actual and the expected column
 * move with that assumption, and a player who protected from somewhere else
 * would see different numbers for the same run.
 */
const ALCHEMY_PREFIX = '/actions/alchemy/';
const ALCHEMY_NOTE = 'After market tax and what was used.';
const CATALYST_NOTE = 'One catalyst is counted per success; a run that ran out of them cost less.';
const COMBAT_PREFIX = '/actions/combat/';
/** The action types whose teas are charged. Fights record their own drinks; enhancing has its own summary */
const TEA_ACTION_TYPES = new Set(
    [
        'milking',
        'foraging',
        'woodcutting',
        'cheesesmithing',
        'crafting',
        'tailoring',
        'cooking',
        'brewing',
        'alchemy',
    ].map((skill) => `/action_types/${skill}`)
);
/**
 * What an alchemy run's profit leaves out, for the hover of its profit lines.
 * @param {Object} logData - Log entry
 * @param {Object} profit - From `calculateProfit`
 * @returns {string[]} Empty for any other action
 */
const alchemyNotes = (logData, profit) =>
    logData.actionHrid?.startsWith(ALCHEMY_PREFIX)
        ? [ALCHEMY_NOTE, ...(profit.catalysts > 0 ? [CATALYST_NOTE] : [])]
        : [];
const noValueReason = (name) => `${name} cannot be sold and has no assumed value, so its worth is unknown.`;
const PROTECT_ASSUMED_NOTE =
    'Protect-from is not recorded in the loot log: both columns assume the cost-optimal ' +
    'protect-from for this item and target, and count protections from the parity of the drops. ' +
    'Both are thinned by your Conservation, since the log does not show which protections it kept.';

/** Costs are understated when a per-attempt material has no price at all. */
const UNPRICED_NOTE = 'a material has no price; costs are understated';
const MATERIAL_PARTIAL_NOTE = 'a material price is a floor (a recipe input has no price); costs are understated';
const PROTECTION_UNPRICED_NOTE = 'the protection item has no price; its cost is left out';
const PROTECTION_PARTIAL_NOTE = 'the protection price is a floor (a recipe input has no price); costs are understated';

/** The loot log export, one row per item per logged session */
export const LOOT_LOG_CSV_COLUMNS = [
    { key: 'sessionStart', label: 'Session Start' },
    { key: 'action', label: 'Action' },
    { key: 'actionHrid', label: 'Action Hrid' },
    { key: 'item', label: 'Item' },
    { key: 'itemHrid', label: 'Item Hrid' },
    { key: 'quantity', label: 'Quantity' },
    { key: 'askValue', label: 'Ask Value' },
    { key: 'bidValue', label: 'Bid Value' },
    { key: 'minimum', label: 'Value Is Minimum' },
    { key: 'guess', label: 'Value Includes Guessed Token Price' },
];

/**
 * A run's profit with revenue taken on one side of the book and inputs on another, and the flags of those two
 * halves only: a floor comes from the revenue side, an overstatement from an input the cost side cannot price.
 * @param {Object} profit - From `calculateProfit`
 * @param {'ask'|'bid'} sell - The side the drops are sold on
 * @param {'ask'|'bid'} buy - The side the inputs are bought on
 * @returns {{value: number, minimum: boolean, unpriced: boolean}}
 */
function profitOnBook(profit, sell, buy) {
    const minimum = sell === 'ask' ? profit.minimumAsk : profit.minimumBid;
    return {
        value: profit[`${sell}Revenue`] - profit[`${buy}Cost`],
        minimum: Boolean(minimum ?? profit.minimum),
        unpriced: Boolean(buy === 'ask' ? profit.unpricedAsk : profit.unpricedBid),
    };
}

/**
 * The profit a loot log line shows: patient/instant, or one figure on the player's profit pricing sides
 * (`lootLogProfitPrices`). Patient lists what it sells and buys with its own offers; instant sells to buy
 * offers and buys at the sell price.
 * @param {Object} profit - From `calculateProfit`
 * @param {Object} [options]
 * @param {number} [options.scale=1] - Multiplier on the run figures (per hour)
 * @param {boolean} [options.shared=false] - Text that leaves the panel
 * @returns {{text: string, title: string, colorBy: number[]}} The marked text, the hover naming all three
 *   figures, and the patient/instant values `getProfitColor` takes
 */
function shownProfit(profit, { scale = 1, shared = false } = {}) {
    const patient = profitOnBook(profit, 'ask', 'bid');
    const instant = profitOnBook(profit, 'bid', 'ask');
    const own = profitOnBook(profit, getPricingMode('profit', 'sell'), getPricingMode('profit', 'buy'));
    const flags = {
        guess: profit.guess,
        assumed: profit.assumed,
        catalystsEstimated: profit.catalystsEstimated,
        // Shared text has no hover to explain the Conservation floor, so it carries no mark for it
        conserved: !shared && profit.conservation,
    };
    const format = (side) => formatLargeNumber(side.value * scale, 1);
    const marked = (side) =>
        valueMark({ ...flags, minimum: side.minimum, unpricedInput: side.unpriced }).prefix + format(side);

    const single = config.getSettingValue?.('lootLogProfitPrices', 'both') === 'settings';
    const pair = markedPair(format(patient), format(instant), {
        ...flags,
        minimumAsk: patient.minimum,
        minimumBid: instant.minimum,
        unpricedAsk: patient.unpriced,
        unpricedBid: instant.unpriced,
    });
    const sides = [patient, instant, own];
    const title = [
        `Patient (list what you sell, buy with your own offers): ${marked(patient)}. ` +
            `Instant (sell to buy offers, buy at the sell price): ${marked(instant)}. ` +
            `Your price settings: ${marked(own)}.`,
        valueMark({
            ...flags,
            minimum: sides.some((side) => side.minimum),
            unpricedInput: sides.some((side) => side.unpriced),
        }).title,
        !single && patient.minimum !== instant.minimum
            ? `Only the ${patient.minimum ? 'patient (first)' : 'instant (second)'} figure is short a price.`
            : '',
    ]
        .filter(Boolean)
        .join(' ');

    return {
        text: single ? marked(own) : pair.text,
        title,
        colorBy: single ? [own.value, own.value] : [patient.value, instant.value],
    };
}

/**
 * A run's profit with its running costs taken off, on the same sides as its other costs.
 * @param {Object} profit - From `calculateProfit`
 * @param {Object} costs - From `LootLogStats#runningCosts`
 * @returns {Object} A new profit object
 */
function withRunningCosts(profit, costs) {
    const askCost = profit.askCost + costs.askCost;
    const bidCost = profit.bidCost + costs.bidCost;
    return {
        ...profit,
        askCost,
        bidCost,
        askProfit: profit.askRevenue - askCost,
        bidProfit: profit.bidRevenue - bidCost,
        unpricedAsk: Boolean(profit.unpricedAsk || costs.unpricedAsk),
        unpricedBid: Boolean(profit.unpricedBid || costs.unpricedBid),
        running: costs,
    };
}

/**
 * A fight lost before its first completed battle still ate its food. Its entry counts 0 actions, which the profit
 * reads as nothing to price; a fight names no inputs, so one action prices the same nothing without the refusal.
 * @param {Object} logData - Log entry
 * @returns {Object} The entry itself, or that copy
 */
function startedRun(logData) {
    const unfinished = logData?.actionHrid?.startsWith(COMBAT_PREFIX) && !logData.actionCount;
    return unfinished ? { ...logData, actionCount: 1 } : logData;
}

/**
 * One added cost as the hover states it. Patient buys on the bid and instant on the ask; a single figure when
 * the two read the same, or when the player's price settings show only one.
 * @param {number} ask - The amount bought at the ask
 * @param {number} bid - The amount bought at the bid
 * @returns {string}
 */
function costAmount(ask, bid) {
    const format = (value) => formatLargeNumber(value, 1);
    if (config.getSettingValue?.('lootLogProfitPrices', 'both') === 'settings') {
        return format(getPricingMode('profit', 'buy') === 'ask' ? ask : bid);
    }
    return format(ask) === format(bid) ? format(ask) : `${format(bid)} patient, ${format(ask)} instant`;
}

/**
 * What was taken off a run beyond its own materials, which part is an estimate, and what could not be counted.
 * @param {Object|undefined} costs - From `LootLogStats#runningCosts`
 * @returns {string[]}
 */
function runningCostNotes(costs) {
    if (!costs) return [];
    const { usage } = costs;
    const total = (group) => {
        const lines = costs.lines.filter((line) => line.group === group);
        if (!lines.length) return null;
        const sum = (side) => Math.abs(lines.reduce((all, line) => all + line[side], 0));
        return costAmount(sum('askTotal'), sum('bidTotal'));
    };
    const notes = [];

    const food = total('food');
    const fight = usage.fight;
    if (fight?.state === 'none') {
        const why = fight.loading ? 'the fight history is not loaded' : 'no record of this fight';
        notes.push(`Food and drinks are not counted: ${why}.`);
    } else if (fight?.state === 'thin') {
        notes.push('Food and drinks are not counted: too little of this fight was recorded.');
    } else if (food && fight.state === 'scaled') {
        const from = fight.percent < 100 ? `the ${fight.percent}% of the run that was recorded` : 'its recorded rate';
        notes.push(`Food and drinks (estimated from ${from}): ${food}.`);
    } else if (food) {
        notes.push(`Food and drinks: ${food}.`);
    } else if (fight) {
        notes.push('This fight used no food or drinks.');
    }

    const keys = total('keys');
    if (keys) notes.push(`Entry keys (1 per chest): ${keys}.`);
    const teas = total('teas');
    if (teas) notes.push(`Teas (estimated from your loadout): ${teas}.`);
    const artisan = total('artisan');
    if (artisan) notes.push(`Artisan savings added back (estimated from your loadout): ${artisan}.`);
    return notes;
}

/**
 * The enhancement level a drop key carries (`/items/foo::12` is +12), 0 for a plain one.
 * @param {string} hrid - A drops key
 * @returns {number}
 */
function enhancementLevelOf(hrid) {
    return Number(String(hrid).match(/::(\d+)$/)?.[1]) || 0;
}

/**
 * A currency's coins per unit on each side. A side the currency rules cannot price counts 0 and is a floor; the
 * other side's figure is not borrowed for it.
 * @param {string} baseHrid - Item HRID without an enhancement suffix
 * @returns {{ask: number, bid: number, minimumAsk: boolean, minimumBid: boolean}|null} Null when neither side
 *   is priced here (the caller reads the item some other way)
 */
function currencySides(baseHrid) {
    const ask = resolveCurrencyValue(baseHrid, 'ask');
    const bid = resolveCurrencyValue(baseHrid, 'bid');
    if (ask === null && bid === null) return null;
    return { ask: ask ?? 0, bid: bid ?? 0, minimumAsk: ask === null, minimumBid: bid === null };
}

/**
 * How long a run took as the row's duration and profit rate lines count it: end time minus start time.
 * @param {Object} logData - Log entry
 * @returns {number} Seconds, 0 without both times
 */
function runSeconds(logData) {
    if (!logData?.startTime || !logData?.endTime) return 0;
    return (new Date(logData.endTime) - new Date(logData.startTime)) / 1000;
}

/**
 * The XP one run gave. Total Level is left out, as it repeats the other skills.
 * @param {Object} logData - Log entry (`xpGains` is `{skillHrid: amount}`)
 * @returns {{total: number, perHour: number|null, skills: Array}|null} Null when the run gave no XP; the rates
 *   are null for a run too short (or without a duration) to have one
 */
function readRunXp(logData) {
    const gains = Object.entries(logData?.xpGains || {}).filter(
        ([hrid, amount]) => hrid !== EXCLUDED_XP_SKILL_HRID && amount > 0
    );
    if (!gains.length) return null;
    const seconds = runSeconds(logData);
    const rate = (amount) => (seconds >= MIN_DAILY_EXTRAPOLATION_SECONDS ? (amount * 3600) / seconds : null);
    const total = gains.reduce((sum, [, amount]) => sum + amount, 0);
    return {
        total,
        perHour: rate(total),
        skills: gains
            .sort(([, a], [, b]) => b - a)
            .map(([skillHrid, amount]) => ({ skillHrid, amount, perHour: rate(amount) })),
    };
}

/** "6.0M total, 807K/hr", or the amount alone where there is no rate */
function describeXp(amount, perHour, noun = ' total') {
    const rate = perHour === null ? '' : `, ${formatLargeNumber(Math.round(perHour), 1)}/hr`;
    return `${formatLargeNumber(Math.round(amount), 1)}${noun}${rate}`;
}

/**
 * Loot log entries as CSV rows, one per item per session.
 *
 * Pure: the pricing and naming come in as functions, so the arithmetic can be
 * tested without a game. The values are the same figures the panel shows —
 * whatever the resolver prices an item at, times the count — as raw numbers a
 * spreadsheet can sum, not the panel's `1.2K`.
 *
 * Enhancing sessions are skipped, exactly as the panel skips drawing them.
 *
 * @param {Array<Object>} entries - Loot log entries (`{startTime, actionHrid, drops}`)
 * @param {Object} resolve - How to read an entry
 * @param {Function} resolve.itemInfo - `(baseHrid) => {name, askPerItem, bidPerItem}`
 * @param {Function} resolve.actionName - `(actionHrid) => string`
 * @returns {Array<Object>} Rows for `LOOT_LOG_CSV_COLUMNS`
 */
export function buildLootLogRows(entries, { itemInfo, actionName }) {
    const rows = [];
    for (const entry of entries || []) {
        if (!entry?.drops) continue;
        if (entry.actionHrid === '/actions/enhancing/enhance') continue;

        const started = new Date(entry.startTime);
        const sessionStart = Number.isNaN(started.getTime()) ? String(entry.startTime || '') : started.toISOString();
        const action = actionName(entry.actionHrid);

        for (const [hrid, count] of Object.entries(entry.drops)) {
            const baseHrid = hrid.replace(/::\d+$/, '');
            // The full key, so a +N drop is priced at its own level
            const info = itemInfo(hrid);
            rows.push({
                sessionStart,
                action,
                actionHrid: entry.actionHrid,
                item: info.name,
                itemHrid: baseHrid,
                quantity: count,
                askValue: (info.askPerItem || 0) * count,
                bidValue: (info.bidPerItem || 0) * count,
                // Either of the two values above is a floor: a chest on its real-priced contents, or a side with no price
                minimum: info.minimum ? 'yes' : '',
                guess: info.guess || info.assumed ? 'yes' : '',
            });
        }
    }
    return rows;
}

/**
 * A loot-log entry as plain text, for the copy button on its value block.
 *
 * Pure, like `buildLootLogRows` — pricing and naming come in as functions, so this can be tested
 * without a game and shares its resolution with the panel and the CSV export rather than
 * inventing a third. Text rather than a table because the point is that it can be pasted
 * straight into a chat message.
 *
 * @param {Object} logData - A loot log entry (`{startTime, endTime, actionHrid, actionCount, drops}`)
 * @param {Object} resolve - How to read the entry
 * @param {Function} resolve.itemInfo - `(baseHrid) => {name, askPerItem, bidPerItem}`
 * @param {Function} resolve.actionName - `(actionHrid) => string`
 * @param {Object|null} [resolve.profit] - From `LootLogStats#takeRunningCosts`
 * @returns {string}
 */
export function buildLootLogSummaryText(logData, { itemInfo, actionName, profit } = {}) {
    if (!logData) return '';

    const started = logData.startTime ? new Date(logData.startTime) : null;
    const ended = logData.endTime ? new Date(logData.endTime) : null;
    const range =
        started && ended && !Number.isNaN(started.getTime()) && !Number.isNaN(ended.getTime())
            ? ` (${started.toLocaleString()} – ${ended.toLocaleString()})`
            : '';

    const lines = [`${actionName(logData.actionHrid)} × ${numberFormatter(logData.actionCount || 0)}${range}`];

    let askTotal = 0;
    let bidTotal = 0;
    let minimumAsk = false;
    let minimumBid = false;
    let guess = false;
    let assumed = false;
    for (const [hrid, count] of Object.entries(logData.drops || {})) {
        const info = itemInfo(hrid);
        const askItemTotal = (info.askPerItem || 0) * count;
        const bidItemTotal = (info.bidPerItem || 0) * count;
        askTotal += askItemTotal;
        bidTotal += bidItemTotal;
        const sides = sideMinimums(info);
        minimumAsk = minimumAsk || sides.ask;
        minimumBid = minimumBid || sides.bid;
        guess = guess || Boolean(info.guess);
        assumed = assumed || Boolean(info.assumed);
        const item = markedPair(formatLargeNumber(askItemTotal, 1), formatLargeNumber(bidItemTotal, 1), info);
        lines.push(`  ${info.name} ×${numberFormatter(count)} — ${item.text}`);
    }

    const total = markedPair(formatLargeNumber(askTotal, 1), formatLargeNumber(bidTotal, 1), {
        minimumAsk,
        minimumBid,
        guess,
        assumed,
    });
    lines.push(`Total: ${total.text} (ask/bid)`);
    if (profit) {
        lines.push(`Profit: ${shownProfit(profit, { shared: true }).text}`);
    }
    const xp = readRunXp(logData);
    if (xp) lines.push(`XP: ${describeXp(xp.total, xp.perHour)}`);

    return lines.join('\n');
}

/**
 * A loot-log entry as ONE line, for the chat box.
 *
 * Chat input is single-line, so this is the compact cousin of
 * {@link buildLootLogSummaryText}: the action and count, the few most valuable
 * drops, the totals and profit, and the luck verdict when there is one. Pure,
 * with the same resolvers.
 *
 * @param {Object} logData - A loot log entry (`{actionHrid, actionCount, drops}`)
 * @param {Object} resolve
 * @param {Function} resolve.itemInfo - `(baseHrid) => {name, askPerItem, bidPerItem}`
 * @param {Function} resolve.actionName - `(actionHrid) => string`
 * @param {Object|null} [resolve.profit]
 * @param {number|null} [resolve.luckPercentile] - In [0, 1]; omitted when not finite
 * @param {number} [resolve.topDrops=3] - How many drops to name, at most — cut further to
 *   fit `maxBytes` before anything else gives way
 * @param {number} [resolve.maxBytes] - The chat limit to fit under; defaults to the game's own
 * @returns {string}
 */
export function buildLootLogChatLine(
    logData,
    { itemInfo, actionName, profit, luckPercentile, topDrops = 3, maxBytes = CHAT_MAX_BYTES } = {}
) {
    if (!logData) return '';

    let askTotal = 0;
    let bidTotal = 0;
    let minimumAsk = false;
    let minimumBid = false;
    let guess = false;
    let assumed = false;
    const drops = [];
    for (const [hrid, count] of Object.entries(logData.drops || {})) {
        const info = itemInfo(hrid);
        const ask = (info.askPerItem || 0) * count;
        const bid = (info.bidPerItem || 0) * count;
        askTotal += ask;
        bidTotal += bid;
        const sides = sideMinimums(info);
        minimumAsk = minimumAsk || sides.ask;
        minimumBid = minimumBid || sides.bid;
        guess = guess || Boolean(info.guess);
        assumed = assumed || Boolean(info.assumed);
        // A drop only the bid prices is ranked by that, not as worth nothing
        drops.push({ name: info.name, count, rank: ask || bid });
    }
    drops.sort((a, b) => b.rank - a.rank || b.count - a.count);

    const luckPart = () => {
        if (!Number.isFinite(luckPercentile)) return null;
        const rank = Math.min(Math.max(Math.round(luckPercentile * 100), 1), 99);
        const lastTwo = rank % 100;
        const suffix = lastTwo >= 11 && lastTwo <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[rank % 10] || 'th';
        return `${rank}${suffix} pct luck`;
    };

    // The action and its count lead every version of the line and never move;
    // everything else is rebuilt as `shown` shrinks
    const build = (shown) => {
        const parts = [`${actionName(logData.actionHrid)} × ${numberFormatter(logData.actionCount || 0)}`];
        if (drops.length > 0) {
            const named = drops.slice(0, shown).map((drop) => `${numberFormatter(drop.count)} ${drop.name}`);
            const more = drops.length - named.length;
            const namedText = named.join(', ');
            const dropsPart = more > 0 ? (namedText ? `${namedText} +${more} more` : `+${more} more`) : namedText;
            if (dropsPart) parts.push(dropsPart);
        }
        const flags = { minimumAsk, minimumBid, guess, assumed };
        const total = markedPair(formatLargeNumber(askTotal, 1), formatLargeNumber(bidTotal, 1), flags);
        parts.push(`total ${total.text}`);
        if (profit) {
            parts.push(`profit ${shownProfit(profit, { shared: true }).text}`);
        }
        const luck = luckPart();
        if (luck) parts.push(luck);
        return parts.join(' | ');
    };

    // Named drops are the one part with room to give: cut how many are listed
    // before anything else — the totals, profit and luck stay put — until the
    // line fits, or there is nothing left to name
    let shown = topDrops;
    let text = build(shown);
    while (utf8Length(text) > maxBytes && shown > 0) {
        shown -= 1;
        text = build(shown);
    }

    // Even naming nothing does not fit — the action name itself, or the totals,
    // are the overflow now, so fall back to the same byte-accurate cut the
    // combat chat message uses for its own worst case
    return utf8Length(text) <= maxBytes ? text : trimToFit(text, maxBytes);
}

/**
 * Shortest run whose 24-hour extrapolation is presented as a rate rather than as
 * "what this would come to if it kept up". Ten minutes: long enough that a single
 * rare drop no longer sets the whole figure.
 */
const MIN_DAILY_EXTRAPOLATION_SECONDS = 600;
/** Most drop-luck percentiles kept for the session (one small number each, keyed per loot-log entry) */
const LUCK_CACHE_MAX = 1000;

class LootLogStats {
    constructor() {
        this.unregisterHandlers = [];
        this.initialized = false;
        this.timerRegistry = createTimerRegistry();
        this.currentLootLogData = null;
        this.itemsSpriteUrl = null;
        this.actionsSpriteUrl = null;
        this.historyEnabled = false;
        /** Bumped per history render and on switch-off, so a render parked on storage cannot land late */
        this.historyRenderGen = 0;
        this.unregisterStatsObserver = null;
        this.unregisterHistoryObserver = null;
        this.historicalBatchSize = 20;
        this.historicalRendered = 0;
        // Percentiles already worked out, keyed by what they were worked out
        // from — an entry that has not changed costs a lookup, not a transform
        this.luckCache = new Map();
        // Drops drawn as a minimum for want of a price: key -> {baseHrid, level, sides}
        this._missingPrices = new Map();
        // Enhancing-run merge: the computed summary of every enhancing entry seen
        // (by characterActionId), and which the user has picked to combine.
        this.enhSummaries = new Map();
        this.enhSelected = new Set();
        // Gathering quantity/efficiency/Processing-chance context, per action object
        // (`dataManager.getActionDetails` hands back the same instance for the same
        // hrid) — a render pass reads this for the same handful of actions across
        // hundreds of rows, and re-parsing gear and drinks per row is wasted work.
        // The action object itself never changes, but the loadout behind the
        // context does (gear, drinks, community buff, achievements, seals), so
        // this is reset at the start of every render pass — `_resetGatheringContextCache` —
        // rather than kept for the instance's whole life.
        this._gatheringContextCache = new WeakMap();
        // `processingConversions()` scans every recipe in `actionDetailMap`; cached
        // by that map's own identity (stable once game data is loaded) so a loot-log
        // render with hundreds of rows scans it once, not once per row.
        this._processingConversionsCache = { source: null, map: null };
        // The session history's fights, for what a run's food cost: {revision, sessions}
        this._fights = null;
        /** Bumped on switch-off, so a history read parked on storage cannot land late */
        this._fightGen = 0;
        // Historical entries as last drawn, so a fight is not handed to a current row an older one is nearer to
        this._historyEntries = null;
        // The last fight-to-entry matching, kept while what it was made from is unchanged
        this._fightMatch = null;
    }

    /**
     * Initialize loot log statistics feature
     */
    async initialize() {
        if (this.initialized) return;

        const statsEnabled = config.getSetting('lootLogStats');
        this.historyEnabled = config.getSetting('lootLogHistory');

        // Neither setting wants the module running.
        if (!statsEnabled && !this.historyEnabled) return;

        // Recording needs the current loot log data every update regardless of
        // which setting asked for it: stats reads it for the live overlays,
        // history reads it to persist and to know which entries are not
        // already on screen.
        const wsHandler = (data) => this.handleLootLogUpdate(data);
        webSocketHook.on('loot_log_updated', wsHandler);
        this.unregisterHandlers.push(() => {
            webSocketHook.off('loot_log_updated', wsHandler);
        });

        // The task token is priced through the expected-value calculator, which finishes starting
        // a beat after the first rows are drawn; rows stamped before then are priced at nothing
        // and would stay that way until an unrelated redraw
        const repriceOnEvReady = () => this.repriceStampedRows();
        dataManager.on('expected_value_initialized', repriceOnEvReady);
        this.unregisterHandlers.push(() => dataManager.off('expected_value_initialized', repriceOnEvReady));

        // Rows are stamped, so one drawn before the market data arrived would keep its minimum mark.
        // Redraw only when a drop that was missing a price has gained one: a redraw closes open breakdowns.
        // The value map is pushed outside the market's own notification, so it is watched too
        const repriceIfFound = () => {
            if (this.missingPricesMoved()) this.repriceStampedRows();
        };
        this.unregisterHandlers.push(onProfitPriceInputsChange(repriceIfFound));
        dataManager.on('market_item_values_updated', repriceIfFound);
        this.unregisterHandlers.push(() => dataManager.off('market_item_values_updated', repriceIfFound));

        // The per-row statistics overlays and the historical entries, each under its own setting
        this.syncParts();
        this.loadFights();

        // Both switches are read live. The registry records this module as started once it has
        // initialized it and never starts it again, so a switch flipped after that is this
        // module's to act on, in either direction.
        for (const key of ['lootLogStats', 'lootLogHistory']) {
            this.unregisterHandlers.push(config.onSettingChange(key, () => this.syncParts()));
        }

        // The enhancing summary prices inputs on the player's Buy side and the piece on their Sell side;
        // a drawn row is stamped by its entry alone, so a moved side (or the profit lines' choice) has to redraw it
        for (const key of [
            'profitCalc_pricingMode',
            'lootLogProfitPrices',
            KEY_PRICING_SETTING,
            ...PATIENT_TICK_SETTING_KEYS,
        ]) {
            this.unregisterHandlers.push(config.onSettingChange(key, () => this.repriceStampedRows()));
        }

        // Finished rows are stamped and never redrawn on their own, so a line switched on or off is redrawn here
        for (const key of ['lootLogDropLuck', 'lootLogEnhancingCost']) {
            this.unregisterHandlers.push(config.onSettingChange(key, () => this.redrawRows()));
        }

        this.watchRunningCosts();

        this.initialized = true;
    }

    /**
     * Redraw rows when what their running costs are worked out from changes: drinks, gear, talismans, which
     * loadout a skill uses. A row whose figures did not move keeps its stamp, so open breakdowns stay open.
     */
    watchRunningCosts() {
        const redraw = () => {
            if (config.getSetting('lootLogStats')) this.processVisibleRows();
        };
        // Items move on every action: only gear and drinks change what a run is charged
        const onItems = (data) => {
            const items = dataManager.getInitClientData()?.itemDetailMap || {};
            const changed = data?.endCharacterItems;
            const matters = (row) => items[row.itemHrid]?.equipmentDetail || items[row.itemHrid]?.consumableDetail;
            if (!changed || changed.some(matters)) redraw();
        };
        for (const [event, handler] of [
            ['items_updated', onItems],
            ['consumables_updated', redraw],
            ['talismans_updated', redraw],
            ['actions_updated', redraw],
        ]) {
            dataManager.on(event, handler);
            this.unregisterHandlers.push(() => dataManager.off(event, handler));
        }
        const loadouts = loadoutSnapshot() || bundledLoadoutSnapshot;
        loadouts.onUpdate?.(redraw);
        this.unregisterHandlers.push(() => loadouts.offUpdate?.(redraw));
    }

    /**
     * Take every statistics line off the rows and draw them again under the current settings.
     */
    redrawRows() {
        if (config.getSetting('lootLogStats')) this.removeStatsOverlays();
        this.repriceStampedRows();
    }

    /**
     * Attach or detach the statistics overlays and the historical entries to match their settings.
     *
     * The loot_log_updated listener stays attached whichever of the two is on, and is never
     * attached here, so switching a part on or off never registers it a second time.
     */
    syncParts() {
        const statsOn = Boolean(config.getSetting('lootLogStats'));
        this.historyEnabled = Boolean(config.getSetting('lootLogHistory'));

        if (statsOn && !this.unregisterStatsObserver) {
            this.unregisterStatsObserver = domObserver.onClass(
                'LootLogStats',
                'LootLogPanel_actionLoot__32gl_',
                (element) => {
                    const allElements = document.querySelectorAll('.LootLogPanel_actionLoot__32gl_');
                    const index = Array.prototype.indexOf.call(allElements, element);
                    this.processLootLogElement(element, index, allElements.length);
                }
            );
            // Rows already on screen were drawn before the watcher existed
            if (this.initialized) this.processVisibleRows();
        } else if (!statsOn && this.unregisterStatsObserver) {
            this.unregisterStatsObserver();
            this.unregisterStatsObserver = null;
            this.removeStatsOverlays();
        }

        if (this.historyEnabled && !this.unregisterHistoryObserver) {
            this.unregisterHistoryObserver = domObserver.onClass(
                'LootLogHistory',
                'LootLogPanel_actionLoots__3oTid',
                () => this.renderHistoricalEntries()
            );
            if (this.initialized && this.currentLootLogData) {
                lootLogHistory.mergeAndSave(this.currentLootLogData);
                this.renderHistoricalEntries();
            }
        } else if (!this.historyEnabled && this.unregisterHistoryObserver) {
            this.unregisterHistoryObserver();
            this.unregisterHistoryObserver = null;
            this.historyRenderGen += 1;
            document.querySelectorAll('.mwi-loot-log-history').forEach((el) => el.remove());
        }
    }

    /**
     * Run the statistics pass over every loot log row on screen.
     */
    processVisibleRows() {
        this._resetGatheringContextCache();
        const lootLogElements = document.querySelectorAll('.LootLogPanel_actionLoot__32gl_');
        withSharedActionContexts(() =>
            lootLogElements.forEach((element, index) =>
                this.processLootLogElement(element, index, lootLogElements.length)
            )
        );
    }

    /**
     * Read the combat session history when it may have changed, and redraw the rows it changes.
     * @returns {Promise<void>}
     */
    async loadFights() {
        try {
            if (!config.getSetting('lootLogStats') && !this.historyEnabled) return;
            // Carries the character, so another one's fights are never read as this one's
            const revision = sessionsRevision();
            if (this._fights?.revision === revision) return;
            const generation = this._fightGen;
            const characterId = dataManager.getCurrentCharacterId?.();
            const { sessions, ok } = await loadSessionsWithStatus();
            // A read that failed is tried again next time
            if (!ok || generation !== this._fightGen) return;
            if (dataManager.getCurrentCharacterId?.() !== characterId) return;
            this._fights = { revision, characterId, sessions };
            // Rows whose figures did not move keep their stamp
            if (config.getSetting('lootLogStats')) this.processVisibleRows();
        } catch (error) {
            console.error('[LootLogStats] Reading the fight history failed:', error);
        }
    }

    /**
     * The fight record a combat entry belongs to, from the session history and the run in progress.
     * @param {Object} logData - Log entry
     * @param {*} characterId - The local character
     * @returns {Object|null}
     */
    fightFor(logData, characterId) {
        const sessions = this._fights?.characterId === characterId ? this._fights.sessions : null;
        // A labyrinth room states its own start and is no zone fight
        const live = combatStatsDataCollector.latestIsLabyrinth ? null : combatStatsDataCollector.getLastRun?.();
        const current = this.currentLootLogData;
        const history = this._historyEntries?.characterId === characterId ? this._historyEntries.entries : null;

        let held = this._fightMatch;
        if (
            !held ||
            held.sessions !== sessions ||
            held.live !== live ||
            held.current !== current ||
            held.history !== history ||
            !held.ids.has(lootEntryIdentity(logData))
        ) {
            const entries = [...(current || []), ...(history || []), logData];
            held = {
                sessions,
                live,
                current,
                history,
                ids: new Set(entries.map(lootEntryIdentity)),
                matched: matchFights(entries, [...(sessions || []), ...(live ? [live] : [])], characterId),
            };
            this._fightMatch = held;
        }
        return held.matched.get(lootEntryIdentity(logData)) || null;
    }

    /**
     * What a run used beyond what its entry names, as counts: its fight's food and drinks, a dungeon's entry
     * keys, and for a skilling run the teas and Artisan of today's loadout for that skill (the game keeps no
     * record of what a past run had slotted).
     * @param {Object} logData - Log entry
     * @returns {{fight: Object|null, keys: {hrid: string, count: number, ask: number, bid: number}|null,
     *   teas: Array<{hrid: string, count: number}>, artisanBonus: number}}
     */
    runningUsage(logData) {
        const usage = { fight: null, keys: null, teas: [], artisanBonus: 0 };
        const actionHrid = logData?.actionHrid;
        if (!actionHrid) return usage;
        const details = dataManager.getActionDetails(actionHrid);

        if (actionHrid.startsWith(COMBAT_PREFIX)) {
            const characterId = dataManager.getCurrentCharacterId?.();
            const record = this.fightFor(logData, characterId);
            usage.fight = fightConsumption(record, logData, characterId);
            if (!record && this._fights?.characterId !== characterId) usage.fight.loading = true;
            const keyHrid = dungeonEntryKey(actionHrid, details);
            const spent = keyHrid ? entryKeysSpent(logData.drops, keyHrid) : 0;
            if (spent > 0) {
                // The key is bought or crafted as the key pricing setting says, on each side. Its price is part of
                // the usage because a crafted key's moves with the tea and gear it would be crafted with
                const { basis } = resolveKeyPricing();
                const unit = (mode) => describeKeyCost(keyHrid, { mode, basis })?.unitCost;
                usage.keys = { hrid: keyHrid, count: spent, ask: unit('ask'), bid: unit('bid') };
            }
            return usage;
        }

        const actionType = actionHrid.startsWith(ALCHEMY_PREFIX) ? '/action_types/alchemy' : details?.type;
        // Time spent queued or paused drinks no tea
        const seconds = getEntryDurationMs(logData) / 1000;
        if (!TEA_ACTION_TYPES.has(actionType) || !(seconds > 0)) return usage;
        try {
            const context = resolveActionContext(actionType);
            const drinks = (context?.drinks || []).filter((drink) => drink?.itemHrid);
            if (!drinks.length) return usage;
            const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
            const equipment = context.equipment ?? dataManager.getEquipment?.();
            const concentration = getDrinkConcentration(equipment, itemDetailMap);
            const each = (calculateDrinksPerHour(concentration) * seconds) / 3600;
            usage.teas = drinks.map((drink) => ({ hrid: drink.itemHrid, count: each }));
            if (details?.inputItems?.length) {
                // Invigoration strengthens the effect, not how fast a tea is drunk
                usage.artisanBonus = parseArtisanBonus(
                    drinks,
                    itemDetailMap,
                    drinkEffectConcentration(equipment, actionType, concentration)
                );
            }
        } catch (error) {
            console.error('[LootLogStats] Reading the teas of this skill failed:', error);
        }
        return usage;
    }

    /**
     * {@link runningUsage} priced on both sides, each as the run's other costs are.
     * @param {Object} logData - Log entry
     * @param {Object} profit - From `calculateProfit`
     * @returns {{usage: Object, lines: Array<Object>, askCost: number, bidCost: number, unpricedAsk: boolean,
     *   unpricedBid: boolean}} Each line's `askTotal`/`bidTotal` is a cost, negative for what Artisan saved
     */
    runningCosts(logData, profit) {
        const usage = this.runningUsage(logData);
        const lines = [];
        let unpricedAsk = false;
        let unpricedBid = false;
        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop().replace(/_/g, ' ');
        const add = (group, hrid, count, ask, bid, estimated) => {
            unpricedAsk = unpricedAsk || !(ask > 0);
            unpricedBid = unpricedBid || !(bid > 0);
            lines.push({
                group,
                hrid,
                name: nameOf(hrid),
                count,
                askTotal: (ask > 0 ? ask : 0) * count,
                bidTotal: (bid > 0 ? bid : 0) * count,
                estimated,
            });
        };
        const addBought = (group, { hrid, count }, estimated) => {
            const prices = getItemPrices(hrid, 0);
            // Remembered, so the row is drawn again once the price turns up
            this.missingDropSides(hrid, 0, prices);
            add(group, hrid, count, prices?.ask, prices?.bid, estimated);
        };

        for (const line of usage.fight?.items || []) addBought('food', line, usage.fight.state === 'scaled');
        for (const tea of usage.teas) addBought('teas', tea, true);

        if (usage.keys) {
            const { hrid, count, ask, bid } = usage.keys;
            if (!(ask > 0) || !(bid > 0)) this.missingDropSides(hrid, 0, getItemPrices(hrid, 0));
            add('keys', hrid, count, ask, bid, false);
        }

        if (usage.artisanBonus > 0) {
            const reduced = this.calculateRunInputCost(logData, { artisanBonus: usage.artisanBonus });
            const askSaved = profit.askCost - (reduced?.askCost ?? profit.askCost);
            const bidSaved = profit.bidCost - (reduced?.bidCost ?? profit.bidCost);
            if (askSaved > 0 || bidSaved > 0) {
                lines.push({
                    group: 'artisan',
                    hrid: '/items/artisan_tea',
                    name: 'Artisan savings',
                    count: null,
                    askTotal: -askSaved,
                    bidTotal: -bidSaved,
                    estimated: true,
                });
            }
        }

        const sum = (side) => lines.reduce((total, line) => total + line[side], 0);
        return { usage, lines, askCost: sum('askTotal'), bidCost: sum('bidTotal'), unpricedAsk, unpricedBid };
    }

    /**
     * The profit the loot log shows: the run's running costs taken off. Only the loot log's own lines use this;
     * {@link calculateProfit} stays without them for callers that charge their own.
     * @param {Object} logData - Log entry
     * @param {Object} profit - From `calculateProfit`
     * @returns {Object}
     */
    takeRunningCosts(logData, profit) {
        return withRunningCosts(profit, this.runningCosts(logData, profit));
    }

    /**
     * Draw every loot log row again, even those whose entry has not changed, now that the prices
     * they were drawn with may have been missing.
     */
    repriceStampedRows() {
        if (config.getSetting('lootLogStats')) {
            document.querySelectorAll('.LootLogPanel_actionLoot__32gl_').forEach((row) => {
                delete row.dataset.mwiLootLogStamp;
            });
            this.processVisibleRows();
        }
        // The historical entries total their rows from the same prices, and are not stamped, so
        // they are rebuilt whole
        if (this.historyEnabled && this.unregisterHistoryObserver) this.renderHistoricalEntries();
    }

    /**
     * Remove the statistics drawn on the game's own loot log rows, and their stamps, so a later
     * pass redraws every row rather than taking an unchanged stamp as already drawn.
     */
    removeStatsOverlays() {
        document.querySelectorAll('.LootLogPanel_actionLoot__32gl_').forEach((row) => this.clearRowOverlays(row));
        document.querySelectorAll('.mwi-enh-merge-panel').forEach((el) => el.remove());
        this.enhSummaries.clear();
        this.enhSelected.clear();
    }

    /**
     * Take everything drawn on one row off it, with its stamp.
     * @param {HTMLElement} row - Loot log element
     */
    clearRowOverlays(row) {
        row.querySelectorAll(
            '.mwi-loot-log-value, .mwi-loot-log-avgtime, .mwi-loot-log-rates, .mwi-loot-log-enhancing'
        ).forEach((el) => el.remove());
        delete row.dataset.mwiLootLogStamp;
    }

    /**
     * Handle loot_log_updated WebSocket message
     * @param {Object} data - WebSocket message data
     */
    handleLootLogUpdate(data) {
        if (!data || !Array.isArray(data.lootLog)) return;

        // A new wave of loot log data is exactly when the character's loadout
        // might have changed since the last one was read
        this._resetGatheringContextCache();

        // Store loot log data for matching with DOM elements
        this.currentLootLogData = data.lootLog;

        // Persist to history if enabled
        if (this.historyEnabled) {
            lootLogHistory.mergeAndSave(data.lootLog);
        }

        // A fight archived since the last read changes what its row costs
        this.loadFights();

        // Process existing loot log elements after short delay
        this.timerRegistry.scheduleTimeout(() => {
            if (config.getSetting('lootLogStats')) {
                this.processVisibleRows();
            }

            if (this.historyEnabled) {
                this.renderHistoricalEntries();
            }
        }, 200);
    }

    /**
     * Process a single loot log DOM element
     * @param {HTMLElement} lootElem - Loot log element
     * @param {number} index - Position of this element among all currently rendered loot log rows
     *   (0 = topmost/newest), matching the native panel's render order
     * @param {number} totalCount - Total number of loot log rows currently rendered
     */
    processLootLogElement(lootElem, index, totalCount) {
        if (index == null || index < 0) return;

        // Extract divs. Our own are left out: the value block sits inside the second one, so counting it would
        // make it the "third" on a redraw and the duration line would keep its old figures
        const divs = [...lootElem.querySelectorAll('div')].filter(
            (div) => !div.closest('.mwi-loot-log-value, .mwi-loot-log-rates, .mwi-loot-log-enhancing')
        );
        if (divs.length < 3) return;

        const secondDiv = divs[1]; // Timestamps
        const thirdDiv = divs[2]; // Duration

        // Extract log data — failures are retried on later loot_log_updated messages
        const logData = this.extractLogData(index, totalCount);
        if (!logData) return;

        const isEnhancing = logData.actionHrid === '/actions/enhancing/enhance';
        // Enhancing has its own opt-in summary and no drop table. When the summary
        // is off, return before stamping so turning it on later re-processes.
        if (isEnhancing && !config.getSetting('lootLogEnhancingCost')) {
            this.clearRowOverlays(lootElem);
            this.injectXpOnly(secondDiv, logData);
            return;
        }

        // Skip re-injection only when the matched log entry hasn't changed since last time;
        // ongoing entries keep updating (endTime/actionCount grow) and must be refreshed
        // What the run used can change on its own: the fight history arriving, or another tea slotted
        const used = isEnhancing ? '' : JSON.stringify(this.runningUsage(logData));
        const stamp = `${logData.endTime || ''}|${logData.actionCount || 0}|${readRunXp(logData)?.total || 0}|${used}`;
        if (lootElem.dataset.mwiLootLogStamp === stamp) return;
        // A new run at the top moves every entry one row down, and the game reuses the rows: what the row showed
        // for another entry goes, whichever kind of entry that was
        this.clearRowOverlays(lootElem);
        lootElem.dataset.mwiLootLogStamp = stamp;

        if (isEnhancing) {
            this.injectXpOnly(secondDiv, logData);
            this.injectEnhancingSummary(secondDiv, logData);
            return;
        }

        // Calculate and inject total value
        this.injectTotalValue(secondDiv, logData);

        // Calculate and inject average time and daily output
        this.injectTimeAndDailyOutput(thirdDiv, logData);
    }

    /**
     * Inject an enhancing cost/luck/profit summary onto an enhancing loot-log
     * entry. Reconstructs the run from the entry's per-level drops and prices it
     * through the shared enhancement calculator (reached via the bundle bridge).
     * @param {HTMLElement} targetDiv - Where to append the summary
     * @param {Object} logData - The loot-log entry
     */
    injectEnhancingSummary(targetDiv, logData) {
        try {
            const prior = targetDiv.querySelector('.mwi-loot-log-enhancing');
            if (prior) prior.remove();

            const run = reconstructEnhancingRun(logData.drops, logData.actionCount);
            if (!run) return;

            const itemDetails = dataManager.getInitClientData()?.itemDetailMap?.[run.baseHrid];
            if (!itemDetails) return;

            const calculateEnhancement = enhancementCalculator()?.calculateEnhancement;
            const params = enhancementConfig()?.getEnhancingParams?.();
            if (typeof calculateEnhancement !== 'function' || !params) return;

            // The protection quote is read once: a craft-priced protection with an unpriced input comes back
            // flagged partial, so the figure is a floor and the row says so instead of reading as firm
            const protectionQuote = getCheapestProtectionPrice(run.baseHrid);
            // A material priced by crafting it, with an input nothing could price, is a floor: the cost is
            // understated, not firm. (A material with no price at all is already flagged by the summary.)
            let materialsPartial = false;
            const summary = computeEnhancingSummary(run, {
                calculateEnhancement,
                params,
                // Same pricing the live Enhancement Tracker uses (the player's profit pricing mode on the
                // buy side, with the production-cost/NPC fallbacks a raw market lookup lacks), so the
                // loot-log figures line up with it.
                materialPrice: (hrid) => {
                    const quote = priceMaterial(hrid);
                    if (quote.partial) materialsPartial = true;
                    return quote.price || 0;
                },
                protectionPrice: () => protectionQuote?.price || 0,
                // What the piece sells for on the player's Sell side. A price filled in from the official
                // value map (nobody lists on that side) is no sale price: unknown, not an estimate booked as profit.
                itemValue: (hrid, level) => {
                    const info = getItemPriceInfo(hrid, { enhancementLevel: level, context: 'profit', side: 'sell' });
                    return info.price === null || info.estimated ? null : info.price;
                },
                itemDetails,
                // Untaxed for an Iron Cow character: it has no market access to pay this on.
                marketTax: isIronCowCharacter() ? 0 : MARKET_TAX,
            });
            if (!summary) return;
            summary.materialsPartial = materialsPartial && summary.materialActual > 0;
            summary.protectionPartial =
                Boolean(protectionQuote?.partial) && (summary.expectedProtects > 0 || summary.actualProtects > 0);

            // The profit line's own figure over the entry's own duration; none when either is missing
            summary.rate = computeProfitRate(summary.profit, logData.startTime, logData.endTime);

            const div = document.createElement('div');
            div.className = 'mwi-loot-log-enhancing';
            div.style.cssText = 'font-size: 13px; margin-top: 4px; line-height: 1.5;';
            div.innerHTML = this.buildEnhancingSummaryHtml(summary);

            // Remember this run so it can be merged with others of the same item.
            const id = logData.characterActionId != null ? String(logData.characterActionId) : null;
            if (id) {
                const itemName = itemDetails.name || run.baseHrid.split('/').pop();
                this.enhSummaries.set(id, { summary, baseHrid: run.baseHrid, itemName });
                div.appendChild(this.buildEnhMergeChip(id));
            }

            targetDiv.appendChild(div);
            this.renderEnhMergePanel();
        } catch (error) {
            console.error('[LootLogStats] Enhancing summary failed:', error);
        }
    }

    /**
     * A small chip that toggles whether this run is in the merge selection.
     * @param {string} id - characterActionId
     * @returns {HTMLElement}
     */
    buildEnhMergeChip(id) {
        const chip = document.createElement('button');
        chip.className = 'mwi-enh-merge-chip';
        chip.dataset.enhId = id;
        this.styleEnhMergeChip(chip, this.enhSelected.has(id));
        chip.addEventListener('click', (event) => {
            event.stopPropagation();
            if (this.enhSelected.has(id)) this.enhSelected.delete(id);
            else this.enhSelected.add(id);
            this.styleEnhMergeChip(chip, this.enhSelected.has(id));
            this.renderEnhMergePanel();
        });
        return chip;
    }

    /**
     * Paint a merge chip for its selected state.
     * @param {HTMLElement} chip
     * @param {boolean} selected
     */
    styleEnhMergeChip(chip, selected) {
        chip.textContent = selected ? '✓ merging' : '+ merge';
        chip.title = 'Select same-item runs to combine into one profit total';
        chip.style.cssText =
            'margin-left: 8px; padding: 0 6px; font-size: 11px; line-height: 1.6; cursor: pointer; ' +
            'border-radius: 4px; border: 1px solid ' +
            (selected ? 'rgba(255,165,0,0.7)' : 'rgba(255,255,255,0.25)') +
            '; background: ' +
            (selected ? 'rgba(255,165,0,0.25)' : 'transparent') +
            '; color: ' +
            (selected ? '#ffcc66' : 'rgba(232,236,245,0.7)') +
            ';';
    }

    /**
     * Draw (or clear) the merged-runs panel at the top of the loot-log list.
     * Shows when two or more entries are selected; asks for same-item entries
     * when the picks are mixed.
     */
    renderEnhMergePanel() {
        const container = document.querySelector('.LootLogPanel_actionLoots__3oTid');
        if (!container) return;

        const existing = container.querySelector('.mwi-enh-merge-panel');
        if (existing) existing.remove();

        const picks = [...this.enhSelected].filter((id) => this.enhSummaries.has(id));
        if (picks.length < 2) return;

        const entries = picks.map((id) => this.enhSummaries.get(id));
        const items = new Set(entries.map((e) => e.baseHrid));

        const panel = document.createElement('div');
        panel.className = 'mwi-enh-merge-panel';
        panel.style.cssText =
            'margin: 6px 0; padding: 7px 10px; font-size: 13px; line-height: 1.5; border-radius: 6px; ' +
            'background: rgba(255,165,0,0.08); border: 1px solid rgba(255,165,0,0.3); color: #e8ecf5;';

        if (items.size > 1) {
            panel.innerHTML =
                `<span style="color:#ffcc66;">Select runs of the same item to merge</span> ` +
                `<span style="color:rgba(232,236,245,0.6);">(${picks.length} picked across ${items.size} items).</span>`;
        } else {
            const merged = mergeEnhancingSummaries(entries.map((e) => e.summary));
            if (merged) {
                merged.protectionPartial = entries.some((e) => e.summary.protectionPartial);
                merged.materialsPartial = entries.some((e) => e.summary.materialsPartial);
            }
            panel.innerHTML = this.buildMergedSummaryHtml(merged, entries[0].itemName);
        }

        const clear = document.createElement('button');
        clear.textContent = '✕ clear';
        clear.style.cssText =
            'margin-left: 8px; padding: 0 6px; font-size: 11px; line-height: 1.6; cursor: pointer; ' +
            'border-radius: 4px; border: 1px solid rgba(255,255,255,0.25); background: transparent; color: rgba(232,236,245,0.7);';
        clear.addEventListener('click', () => this.clearEnhMerge());
        panel.appendChild(clear);

        container.prepend(panel);
    }

    /**
     * Format the merged-runs total.
     * @param {Object} m - From mergeEnhancingSummaries
     * @param {string} itemName
     * @returns {string} HTML
     */
    buildMergedSummaryHtml(m, itemName) {
        const fmt = (n) => formatLargeNumber(Math.round(n), 1);
        const factor = (a, e) => (e > 0 ? (a / e).toFixed(2) + '×' : '—');
        const GOOD = '#00c46a';
        const BAD = '#ff5d6c';
        const diffColor = m.diff <= 0 ? GOOD : BAD;
        const diffWord = m.diff <= 0 ? 'below' : 'above';

        let html =
            `<span style="color:#ffcc66; font-weight:600;">Merged ${m.runs} runs — ${itemName}</span>` +
            ` <span style="color:rgba(232,236,245,0.6);">(${m.successes}/${m.runs} reached target)</span>`;
        html += ` · Total ${fmt(m.totalActual)} (${factor(m.totalActual, m.totalExpected)} exp ${fmt(m.totalExpected)})`;
        html += ` · <span style="color:${diffColor};">${fmt(Math.abs(m.diff))} ${diffWord} exp</span>`;
        if (m.profit != null) {
            const profitColor = m.profit >= 0 ? GOOD : BAD;
            const sign = m.profit >= 0 ? '+' : '−';
            html += ` · <span style="color:${profitColor}; font-weight:600;">Profit ${sign}${fmt(Math.abs(m.profit))}</span>`;
        } else {
            html += ` · <span style="color:rgba(232,236,245,0.6);">Profit: a run has no resale price</span>`;
        }
        if (m.materialsUnpriced) {
            html += ` · <span style="color:rgba(232,236,245,0.6);">${UNPRICED_NOTE}</span>`;
        }
        if (m.protectionUnpriced) {
            html += ` · <span style="color:rgba(232,236,245,0.6);">${PROTECTION_UNPRICED_NOTE}</span>`;
        }
        if (m.materialsPartial) {
            html += ` · <span style="color:rgba(232,236,245,0.6);">${MATERIAL_PARTIAL_NOTE}</span>`;
        }
        if (m.protectionPartial) {
            html += ` · <span style="color:rgba(232,236,245,0.6);">${PROTECTION_PARTIAL_NOTE}</span>`;
        }
        return html;
    }

    /** Drop the merge selection and clear its panel. */
    clearEnhMerge() {
        this.enhSelected.clear();
        document.querySelectorAll('.mwi-enh-merge-chip').forEach((chip) => this.styleEnhMergeChip(chip, false));
        this.renderEnhMergePanel();
    }

    /**
     * Format the enhancing summary as a compact colored line.
     * @param {Object} s - From computeEnhancingSummary
     * @returns {string} HTML
     */
    buildEnhancingSummaryHtml(s) {
        const fmt = (n) => formatLargeNumber(Math.round(n), 1);
        const factor = (a, e) => (e > 0 ? (a / e).toFixed(2) + '×' : '—');
        const GOOD = '#00c46a';
        const BAD = '#ff5d6c';
        const DIM = 'rgba(232, 236, 245, 0.6)';

        const status = s.success ? 'Success' : 'Fail';
        const statusColor = s.success ? GOOD : BAD;
        const matColor = s.materialActual <= s.materialExpected ? GOOD : BAD;
        const diffColor = s.diff <= 0 ? GOOD : BAD;
        const diffWord = s.diff <= 0 ? 'below' : 'above';

        let html = `<span style="color:${statusColor}; font-weight:600;">[${status} +${s.targetLevel}]</span>`;
        html +=
            ` <span style="color:${matColor};">Mat ${fmt(s.materialActual)} ` +
            `(${factor(s.materialActual, s.materialExpected)} exp ${fmt(s.materialExpected)})</span>`;
        if (s.protectExpected > 0 || s.protectActual > 0) {
            const protColor = s.protectActual <= s.protectExpected ? GOOD : BAD;
            html +=
                ` · <span style="color:${protColor};" title="${PROTECT_ASSUMED_NOTE}">Prot ${fmt(s.protectActual)} ` +
                `(${factor(s.protectActual, s.protectExpected)} exp ${fmt(s.protectExpected)})</span>`;
        }
        html +=
            ` · <span style="color:${diffColor};">Total ${fmt(s.totalActual)} — ` +
            `${fmt(Math.abs(s.diff))} ${diffWord} exp</span>`;
        if (s.profit != null) {
            const profitColor = s.profit >= 0 ? GOOD : BAD;
            const sign = s.profit >= 0 ? '+' : '−';
            html += ` · <span style="color:${profitColor}; font-weight:600;">Profit ${sign}${fmt(Math.abs(s.profit))}</span>`;
        } else {
            html += ` · <span style="color:${DIM};">Profit: no +${s.targetLevel} price</span>`;
        }
        if (s.profit != null && s.rate) {
            const rateColor = s.rate.perHour >= 0 ? GOOD : BAD;
            const rateSign = s.rate.perHour >= 0 ? '+' : '−';
            html +=
                `<br><span style="color:${rateColor}; font-weight:600;">Rate: ${rateSign}${fmt(Math.abs(s.rate.perHour))}/h</span>` +
                ` <span style="color:${DIM};">(over ${timeReadable(s.rate.seconds)})</span>`;
        }
        if (s.materialsUnpriced) html += ` · <span style="color:${DIM};">${UNPRICED_NOTE}</span>`;
        if (s.protectionUnpriced) html += ` · <span style="color:${DIM};">${PROTECTION_UNPRICED_NOTE}</span>`;
        if (s.materialsPartial) html += ` · <span style="color:${DIM};">${MATERIAL_PARTIAL_NOTE}</span>`;
        if (s.protectionPartial) html += ` · <span style="color:${DIM};">${PROTECTION_PARTIAL_NOTE}</span>`;
        return html;
    }

    /**
     * Resolve the loot log entry matching a rendered DOM row by position.
     *
     * The native panel renders one row per `lootLog` array entry, newest first (i.e. the
     * reverse of array order), with no filtering — so a row's position among its siblings maps
     * directly to an array index. This avoids reverse-parsing the displayed, locale-formatted
     * date string (which previously only recognized a handful of hardcoded locale formats —
     * CN, EN-US, DE — and silently failed to match for any other locale/browser).
     *
     * @param {number} index - Row position (0 = topmost/newest)
     * @param {number} totalCount - Total rendered rows at the time `index` was computed
     * @returns {Object|null} Log data object or null if extraction fails
     */
    extractLogData(index, totalCount) {
        if (!this.currentLootLogData || !Array.isArray(this.currentLootLogData)) {
            return null;
        }

        // Only trust the position mapping when the rendered row count matches the current data
        // length — if they differ, the DOM is mid-update, so skip and retry on the next pass.
        if (totalCount !== this.currentLootLogData.length) {
            return null;
        }

        const arrayIndex = this.currentLootLogData.length - 1 - index;
        return this.currentLootLogData[arrayIndex] || null;
    }

    /**
     * The sides on which a market-priced drop counts as 0 for want of a price, so the figure on that side is a
     * minimum: a tradable item, an enhanced drop or a chest. An untradable plain item has no market price to miss.
     * A price is never borrowed from the other side. The drop is remembered for {@link missingPricesMoved}.
     * @param {string} baseHrid - Item HRID without an enhancement suffix
     * @param {number} level - Enhancement level
     * @param {{ask: ?number, bid: ?number}|null} prices - From `getItemPrices`
     * @returns {{ask: boolean, bid: boolean}}
     */
    missingDropSides(baseHrid, level, prices) {
        const whole = { ask: false, bid: false };
        const sides = { ask: !(prices?.ask > 0), bid: !(prices?.bid > 0) };
        if (!sides.ask && !sides.bid) return whole;
        const details = dataManager.getItemDetails(baseHrid);
        if (!(level > 0 || details?.isTradable === true || Boolean(details?.isOpenable))) return whole;
        this._missingPrices.set(`${baseHrid}::${level}`, { baseHrid, level, sides });
        return sides;
    }

    /**
     * Whether any side remembered as missing a price has one now. Those drops are forgotten; a redraw records
     * again whatever is still missing.
     * @returns {boolean}
     */
    missingPricesMoved() {
        let moved = false;
        for (const [key, { baseHrid, level, sides, untradable, untradableInput }] of this._missingPrices) {
            if (untradable || untradableInput) {
                const resolve = untradableInput ? this.untradableCost : this.untradableDrop;
                if (resolve.call(this, baseHrid, level, getItemPrices(baseHrid, level))?.none) continue;
                this._missingPrices.delete(key);
                moved = true;
                continue;
            }
            const prices = getItemPrices(baseHrid, level);
            if (!((sides.ask && prices?.ask > 0) || (sides.bid && prices?.bid > 0))) continue;
            this._missingPrices.delete(key);
            moved = true;
        }
        return moved;
    }

    /**
     * An item nobody can sell and no quote prices, as a drop: an untradable cape at the value the alchemy
     * calculator assumes for it, anything else unknown.
     * @param {string} baseHrid - Item HRID without an enhancement suffix
     * @param {number} level - Enhancement level
     * @param {{ask: ?number, bid: ?number}|null} prices - From `getItemPrices`
     * @returns {{ask: number, bid: number}|{none: string}|null} Null when the item is not such a one;
     *   `none` is the name of an item with no assumed value
     */
    untradableDrop(baseHrid, level, prices) {
        if (prices?.ask > 0 || prices?.bid > 0) return null;
        const details = dataManager.getItemDetails(baseHrid);
        // The game leaves `isTradable` off untradable gear, so anything but true counts
        if (!details || details.isTradable === true || details.isOpenable) return null;
        const cape = isUntradableCape(baseHrid);
        // An enhanced piece of anything else has a listing of its own to miss: the missing-price mark covers it
        if (!cape && level > 0) return null;
        if (cape) {
            const [ask, bid] = ['ask', 'bid'].map((mode) => {
                const cape = getUntradableCapeValue(baseHrid, level, { mode });
                return cape?.value > 0 && !cape.partial ? cape.value : null;
            });
            if (ask !== null && bid !== null) return { ask, bid };
        }
        this._missingPrices.set(`untradable:${baseHrid}::${level}`, { baseHrid, level, untradable: true });
        return { none: details.name || baseHrid, cape };
    }

    /**
     * One unit of a consumed item nobody can sell and no quote prices, costed as the Transmute History does
     * (assumed cape value, else refinement cost).
     * @param {string} hrid - Item HRID
     * @param {number} level - Enhancement level
     * @param {{ask: ?number, bid: ?number}|null} prices - From `getItemPrices`
     * @returns {{ask: number, bid: number}|{none: string}|null} As {@link untradableDrop}
     */
    untradableCost(hrid, level, prices) {
        if (prices?.ask > 0 || prices?.bid > 0) return null;
        const details = dataManager.getItemDetails(hrid);
        if (!details || details.isTradable === true || details.isOpenable) return null;
        const [ask, bid] = ['ask', 'bid'].map((mode) => {
            const quote = priceInputWithRefinementFallback(hrid, null, {
                enhancementLevel: level,
                capeValue: (cape, at, options) => getUntradableCapeValue(cape, at, { ...options, mode }),
            });
            return quote.unpriced ? null : quote.price;
        });
        if (ask !== null && bid !== null) return { ask, bid };
        // Remembered, so the row is drawn again once it can be costed
        this._missingPrices.set(`untradable-cost:${hrid}::${level}`, { baseHrid: hrid, level, untradableInput: true });
        return { none: details.name || hrid };
    }

    /**
     * Calculate total value of drops
     * @param {Object} drops - Drops object { [itemHrid]: count, ... }
     * @returns {{askTotal: number, bidTotal: number, minimum: boolean, minimumAsk: boolean, minimumBid: boolean,
     *   guess: boolean}} `minimumAsk`/`minimumBid`: that total is a floor, since a chest was valued on its
     *   real-priced contents alone or a drop with a market price to miss counts as 0 on that side; `minimum`:
     *   either is; `guess`: a dungeon token priced from the game's value map is counted at that price
     */
    calculateTotalValue(drops) {
        let askTotal = 0;
        let bidTotal = 0;
        let minimumAsk = false;
        let minimumBid = false;
        let guess = false;
        // Set only when they happen: a cape counted at its assumed value, and the name of an item with none
        let assumed = false;
        let noValue = null;
        const result = () => ({
            ...(assumed && { assumed }),
            ...(noValue && { noValue }),
            askTotal,
            bidTotal,
            minimum: minimumAsk || minimumBid,
            minimumAsk,
            minimumBid,
            guess,
        });

        if (!drops) return result();

        for (const [hrid, count] of Object.entries(drops)) {
            // Strip enhancement level from HRID
            const baseHrid = hrid.replace(/::\d+$/, '');

            // Coins are base currency — not in marketplace, face value is 1
            if (baseHrid === '/items/coin') {
                askTotal += count;
                bidTotal += count;
                continue;
            }

            // Cowbells and tokens have no order book — value them the way the rest of Toolasha does
            const currency = currencySides(baseHrid);
            if (currency) {
                askTotal += currency.ask * count;
                bidTotal += currency.bid * count;
                minimumAsk = minimumAsk || currency.minimumAsk;
                minimumBid = minimumBid || currency.minimumBid;
                if (isCurrencyValueGuessed(baseHrid, 'ask') || isCurrencyValueGuessed(baseHrid, 'bid')) guess = true;
                continue;
            }

            // Openable containers (caches, chests) are worth their expected value. A chest holding a guessed
            // price counts its real-priced contents only and flags the total a minimum; it never falls through
            // to the chest's own market price, and its figure is already net of tax
            const chest = this.chestPricing(baseHrid);
            if (chest) {
                askTotal += chest.value * count;
                bidTotal += chest.value * count;
                if (chest.minimum) minimumAsk = minimumBid = true;
                continue;
            }

            // Get market prices, at the level the drop came with: a +N piece is not worth its +0 price
            const level = enhancementLevelOf(hrid);
            const prices = getItemPrices(baseHrid, level);
            const unsold = this.untradableDrop(baseHrid, level, prices);
            if (unsold?.none) {
                noValue = unsold.none;
                // A cape is worth something, so the total is short of it; another item nobody can sell adds nothing
                if (unsold.cape) minimumAsk = minimumBid = true;
                continue;
            }
            if (unsold) {
                assumed = true;
                askTotal += unsold.ask * count;
                bidTotal += unsold.bid * count;
                continue;
            }
            const ask = prices?.ask || 0;
            const bid = prices?.bid || 0;
            // A drop that counts as nothing for want of a price makes that side's total a floor rather than a
            // whole figure with a 0 in it
            const missing = this.missingDropSides(baseHrid, level, prices);
            minimumAsk = minimumAsk || missing.ask;
            minimumBid = minimumBid || missing.bid;
            if (!prices) continue;

            askTotal += ask * count;
            bidTotal += bid * count;
        }

        return result();
    }

    /**
     * What an openable item is worth as a drop, by its contents, and whether that is a minimum.
     * One rule for every loot log figure that prices a chest — totals, profit, the per-item rows, the
     * expected run value and the drop-luck model — so none measures a pricing gap against another.
     * @param {string} baseHrid - Item HRID without an enhancement suffix
     * @param {{full?: boolean}} [options] - `full`: the whole expected value, guessed contents included
     * @returns {{value: number, minimum: boolean}|null} Null when the item is not a chest or nothing priced it
     *   (the caller then reads its market price); `value` is net of tax already
     */
    chestPricing(baseHrid, { full = false } = {}) {
        if (!expectedValueCalculator.isInitialized) return null;
        if (!dataManager.getItemDetails(baseHrid)?.isOpenable) return null;
        const evData = expectedValueCalculator.calculateExpectedValue(baseHrid);
        if (full && evData?.expectedValue > 0)
            return { value: evData.expectedValue, minimum: Boolean(evData.isPartial) };
        return describeChestValue(evData, () => expectedValueCalculator.calculateFirmContainerValue(baseHrid));
    }

    /**
     * Calculate the market cost of inputs consumed by a logged action run.
     * @param {string} actionHrid - Action HRID
     * @param {number} actionCount - Number of completed actions
     * @param {Object} [options]
     * @param {number} [options.artisanBonus=0] - Artisan reduction the run was played under, as a
     *   decimal; applied to the regular inputs at its average, never to the upgrade item. A loot
     *   log entry does not say what the run consumed, so a caller that does not know leaves it 0
     * @param {string} [options.primaryItemHash] - The run's upgrade stack, which names the level the upgrade
     *   item was consumed at; without it the upgrade item is +0
     * @returns {Object|null} { askCost, bidCost, inputs: [{hrid, name, count, askTotal, bidTotal}] },
     *   or null when the action's inputs cannot be resolved (unknown action; alchemy goes through
     *   {@link calculateAlchemyCost})
     */
    calculateInputCost(actionHrid, actionCount, { artisanBonus = 0, primaryItemHash } = {}) {
        if (!actionHrid || !actionCount) return null;

        // Alchemy consumes item-specific inputs not present in actionDetailMap: see calculateAlchemyCost
        if (actionHrid.startsWith('/actions/alchemy/')) return null;

        const actionDetails = dataManager.getActionDetails(actionHrid);
        if (!actionDetails) return null;

        const keep = 1 - Math.min(Math.max(Number(artisanBonus) || 0, 0), 1);
        const consumed = (actionDetails.inputItems || []).map((input) => ({
            hrid: input.itemHrid,
            count: (input.count || 0) * keep * actionCount,
        }));
        // One upgrade unit per action on top of the inputs, even when it is the same
        // item as one of them (every advanced+ charm takes 8 of its lower charm as
        // input and one more in the upgrade slot). An enhanced upgrade unit is another
        // market item than those inputs, so it keeps a line of its own
        const upgradeHrid = actionDetails.upgradeItemHrid;
        if (upgradeHrid) {
            const level = upgradeStackLevel(upgradeHrid, { primaryItemHash });
            const line = level === 0 && consumed.find((c) => c.hrid === upgradeHrid);
            if (line) line.count += actionCount;
            else consumed.push({ hrid: upgradeHrid, count: actionCount, level });
        }

        let askCost = 0;
        let bidCost = 0;
        // Per side: a profit read on the ask is not wrong because the bid is missing, and the reverse
        let unpricedAsk = false;
        let unpricedBid = false;
        const inputs = [];
        let assumed = false;
        let unknown = null;
        for (const { hrid, count, level = 0 } of consumed) {
            let askPerItem = 1;
            let bidPerItem = 1;
            let name = 'Coins';
            if (hrid !== '/items/coin') {
                const prices = getItemPrices(hrid, level);
                const unsold = count > 0 ? this.untradableCost(hrid, level, prices) : null;
                if (unsold?.none) unknown = noValueReason(unsold.none);
                else if (unsold) assumed = true;
                askPerItem = unsold?.ask ?? prices?.ask ?? 0;
                bidPerItem = unsold?.bid ?? prices?.bid ?? 0;
                // A side nothing quotes counts as no cost at all: the profit is overstated, so say so
                if (!unsold && !(askPerItem > 0)) unpricedAsk = true;
                if (!unsold && !(bidPerItem > 0)) unpricedBid = true;
                name = dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop().replace(/_/g, ' ');
                if (level > 0) {
                    name = `${name} +${level}`;
                    // Remembered, so the row is drawn again once the price turns up
                    if (!unsold) this.missingDropSides(hrid, level, prices);
                }
            }
            askCost += askPerItem * count;
            bidCost += bidPerItem * count;
            inputs.push({ hrid, name, count, askTotal: askPerItem * count, bidTotal: bidPerItem * count });
        }

        if (unknown) return { unknown };
        return { askCost, bidCost, inputs, unpricedAsk, unpricedBid, assumed };
    }

    /**
     * {@link calculateInputCost} of a logged run, with its upgrade item at the level the entry names.
     * @param {Object} logData - Log entry
     * @param {Object} [options] - As for {@link calculateInputCost}
     * @returns {Object|null} As {@link calculateInputCost}
     */
    calculateRunInputCost(logData, options = {}) {
        return this.calculateInputCost(logData.actionHrid, logData.actionCount, {
            ...options,
            primaryItemHash: logData.primaryItemHash,
        });
    }

    /**
     * The cost of an alchemy run, from what its entry names: see {@link readAlchemyRun}. Drinks are left out,
     * as they are for every other action here.
     * @param {Object} logData - Log entry
     * @returns {Object} As {@link calculateInputCost}, plus `returnedKey`/`returned` (copies of the input that
     *   came back, already taken off the input, so not revenue) and `conservation`; or `{unknown}` with why
     */
    calculateAlchemyCost(logData) {
        const run = readAlchemyRun(logData, (hrid) => dataManager.getItemDetails(hrid));
        if (run.unknown) return run;

        let askCost = 0;
        let bidCost = 0;
        let unpricedAsk = false;
        let unpricedBid = false;
        const inputs = [];
        let assumed = false;
        let unknown = null;
        const add = (hrid, level, count, name) => {
            let askPerItem = 1;
            let bidPerItem = 1;
            if (hrid !== '/items/coin') {
                const prices = getItemPrices(hrid, level);
                const unsold = count > 0 ? this.untradableCost(hrid, level, prices) : null;
                if (unsold?.none) unknown = noValueReason(unsold.none);
                else if (unsold) assumed = true;
                askPerItem = unsold?.ask ?? (prices?.ask > 0 ? prices.ask : 0);
                bidPerItem = unsold?.bid ?? (prices?.bid > 0 ? prices.bid : 0);
                if (count > 0 && !unsold) {
                    unpricedAsk = unpricedAsk || !askPerItem;
                    unpricedBid = unpricedBid || !bidPerItem;
                    // Remembered, so the row is drawn again once the price turns up
                    this.missingDropSides(hrid, level, prices);
                }
            }
            askCost += askPerItem * count;
            bidCost += bidPerItem * count;
            inputs.push({ hrid, name, count, askTotal: askPerItem * count, bidTotal: bidPerItem * count });
        };
        const nameOf = (hrid) => dataManager.getItemDetails(hrid)?.name || hrid.split('/').pop().replace(/_/g, ' ');

        const level = run.level > 0 ? ` +${run.level}` : '';
        const back = run.returned > 0 ? ` (after ${numberFormatter(run.returned)} returned)` : '';
        add(run.inputHrid, run.level, run.used, `${nameOf(run.inputHrid)}${level}${back}`);
        if (run.catalystHrid) add(run.catalystHrid, 0, run.catalysts, nameOf(run.catalystHrid));
        if (run.coinFee > 0) add('/items/coin', 0, run.coinFee, 'Coins');

        let conservation = false;
        if (run.catalysts > 0) {
            // The gear the alchemy calculator reads: the game keeps no record of what a past run wore
            const equipment = resolveActionContext('/action_types/alchemy').equipment ?? dataManager.getEquipment();
            conservation = talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation) > 0;
        }

        if (unknown) return { unknown };
        return {
            askCost,
            bidCost,
            inputs,
            unpricedAsk,
            unpricedBid,
            assumed,
            catalysts: run.catalysts,
            catalystsEstimated: run.catalystsEstimated,
            returnedKey: run.returnedKey,
            returned: run.returned,
            conservation,
        };
    }

    /**
     * Calculate profit for a logged action run: drop revenue after market tax
     * minus the cost of consumed inputs.
     * @param {Object} logData - Log entry ({actionHrid, actionCount, drops})
     * @param {Object} [options] - Passed to {@link calculateInputCost}
     * @param {boolean} [options.fullChests=false] - Value chests at their full expected value, guessed contents
     *   included, instead of the firm figure. For a caller that compares this profit with a forecast, whose
     *   bonus-drop revenue uses the full value: a firm actual would read as a forecast that runs high
     * @returns {{askProfit: number, bidProfit: number, askRevenue: number, bidRevenue: number, askCost: number,
     *   bidCost: number, inputs: Array<Object>, minimum: boolean, minimumAsk: boolean, minimumBid: boolean,
     *   guess: boolean}|null} Null when not computable. The `minimum` flags and `guess` as for
     *   {@link calculateTotalValue}: that side's revenue is a floor, so its profit is too
     */
    calculateProfit(logData, options = {}) {
        const profit = this.profitOrReason(logData, options);
        return profit?.unknown ? null : profit;
    }

    /**
     * {@link calculateProfit}, saying why when there is no figure.
     * @param {Object} logData - Log entry
     * @param {Object} [options] - As for {@link calculateProfit}
     * @returns {Object|{unknown: string}|null}
     */
    profitOrReason(logData, options = {}) {
        if (!logData?.drops) return null;

        const inputCost = logData.actionHrid?.startsWith(ALCHEMY_PREFIX)
            ? this.calculateAlchemyCost(logData)
            : this.calculateRunInputCost(logData, options);
        if (!inputCost || inputCost.unknown) return inputCost;
        let assumed = Boolean(inputCost.assumed);

        // Revenue after the marketplace tax (coins are untaxed face value; an Iron Cow
        // character never pays this tax at all — it has no market access to pay it on)
        let askRevenue = 0;
        let bidRevenue = 0;
        let minimumAsk = false;
        let minimumBid = false;
        let guess = false;
        const taxRate = isIronCowCharacter() ? 0 : MARKET_TAX;
        // The game pays qty * floor(price * 0.96): a stack of one market price is taxed unit by unit
        const netOfTax = (total, count) =>
            taxRate > 0 && count > 0 ? count * floorPriceAfterTax(total / count, taxRate) : total;
        for (const [hrid, dropped] of Object.entries(logData.drops)) {
            const count = hrid === inputCost.returnedKey ? dropped - inputCost.returned : dropped;
            if (!(count > 0)) continue;
            const baseHrid = hrid.replace(/::\d+$/, '');
            if (baseHrid === '/items/coin') {
                askRevenue += count;
                bidRevenue += count;
                continue;
            }
            // Cowbell and token values are already net of tax, like container EV
            const currency = currencySides(baseHrid);
            if (currency) {
                askRevenue += currency.ask * count;
                bidRevenue += currency.bid * count;
                minimumAsk = minimumAsk || currency.minimumAsk;
                minimumBid = minimumBid || currency.minimumBid;
                if (isCurrencyValueGuessed(baseHrid, 'ask') || isCurrencyValueGuessed(baseHrid, 'bid')) guess = true;
                continue;
            }
            // Container EV already taxes its market contents and keeps coins at
            // face value. It is net revenue, so do not tax it a second time. A chest whose contents
            // include a guessed price counts its real-priced contents only and never reaches the
            // market-price path below, which would tax and price the chest as if it were sold.
            const chest = this.chestPricing(baseHrid, { full: options.fullChests });
            if (chest) {
                askRevenue += chest.value * count;
                bidRevenue += chest.value * count;
                if (chest.minimum) minimumAsk = minimumBid = true;
                continue;
            }
            const priced = this.calculateTotalValue({ [hrid]: count });
            // An item with no value at all would leave revenue out by an unknown amount
            if (priced.noValue) return { unknown: noValueReason(priced.noValue) };
            // Never sold, so never taxed
            assumed = assumed || Boolean(priced.assumed);
            askRevenue += priced.assumed ? priced.askTotal : netOfTax(priced.askTotal, count);
            bidRevenue += priced.assumed ? priced.bidTotal : netOfTax(priced.bidTotal, count);
            minimumAsk = minimumAsk || priced.minimumAsk;
            minimumBid = minimumBid || priced.minimumBid;
        }

        return {
            conservation: Boolean(inputCost.conservation),
            ...(assumed && { assumed }),
            catalysts: inputCost.catalysts || 0,
            ...(inputCost.catalystsEstimated && { catalystsEstimated: true }),
            askProfit: askRevenue - inputCost.askCost,
            bidProfit: bidRevenue - inputCost.bidCost,
            // The two halves of each profit, for a caller that prices revenue and inputs on different sides
            askRevenue,
            bidRevenue,
            askCost: inputCost.askCost,
            bidCost: inputCost.bidCost,
            inputs: inputCost.inputs,
            minimum: minimumAsk || minimumBid,
            minimumAsk,
            minimumBid,
            guess,
            unpricedAsk: inputCost.unpricedAsk,
            unpricedBid: inputCost.unpricedBid,
        };
    }

    /**
     * Calculate the expected total value for a completed run of `actionCount` actions,
     * from the action's drop table odds (drop rate × average count × gathering
     * quantity), with Processing's own share of that priced as the processed item
     * rather than the raw it consumed — the same split `buildLuckReading`'s income
     * reads off the actual drops, and what `calculateTotalValue` prices whatever a
     * Processing run actually turned raw material into. Without this a Processing
     * run's "Expected" figure priced every roll as raw, so the comparison drifted
     * by the raw/processed value gap on every such run, buffed or not. Available
     * only for actions with a static drop table (gathering); combat drops come from
     * the monster, not the action, and production has none.
     * @param {string} actionHrid - Action HRID
     * @param {number} actionCount - Number of completed actions
     * @returns {{askExpected: number, bidExpected: number, minimum: boolean, minimumAsk: boolean,
     *   minimumBid: boolean}|null} Null when unavailable; the `minimum` flags as for {@link calculateTotalValue}
     */
    calculateExpectedRunValue(actionHrid, actionCount) {
        if (!actionHrid || !actionCount) return null;

        const actionDetails = dataManager.getActionDetails(actionHrid);
        const dropTable = actionDetails?.dropTable;
        if (!dropTable || dropTable.length === 0) return null;

        // The game multiplies every gathered count by 1 + gathering quantity
        const gatheringQuantity = this.gatheringQuantityFor(actionDetails);
        // Talisman Abundance triples a gathered count with its chance. This is an expectation, so it is added here;
        // the drops a run actually recorded already carry every triple that happened and are never scaled
        const abundance = this.abundanceFor(actionDetails);
        const quantityMultiplier = (1 + gatheringQuantity) * (1 + 2 * abundance);
        const efficiencyContext = this._gatheringEfficiencyContext(actionDetails);
        const conversions = this._processingConversions();

        let askExpected = 0;
        let bidExpected = 0;
        let hasAnyPrice = false;
        let minimumAsk = false;
        let minimumBid = false;
        const addPriced = (itemHrid, count) => {
            if (!(count > 0)) return;
            if (itemHrid === '/items/coin') {
                askExpected += count;
                bidExpected += count;
                hasAnyPrice = true;
                return;
            }
            const priced = this.priceExpectedDrop(itemHrid, count);
            if (priced) {
                askExpected += priced.ask;
                bidExpected += priced.bid;
                minimumAsk = minimumAsk || priced.minimumAsk;
                minimumBid = minimumBid || priced.minimumBid;
                hasAnyPrice = true;
            } else {
                const missing = this.missingDropSides(itemHrid, 0, null);
                minimumAsk = minimumAsk || missing.ask;
                minimumBid = minimumBid || missing.bid;
            }
        };

        for (const drop of dropTable) {
            const dropRate = drop.dropRate || 0;
            const avgCount = ((drop.minCount || 0) + (drop.maxCount || 0)) / 2;
            if (dropRate <= 0 || avgCount <= 0) continue;

            let rawCount = dropRate * avgCount * quantityMultiplier * actionCount;

            // Processing rolls once per completion, pooled across efficiency repeats
            // (mirrors gathering-profit.js); what it converts is priced as the
            // processed item, not counted twice as the raw it was made from.
            const conversion = conversions.get(drop.itemHrid);
            if (
                conversion?.conversionRatio > 0 &&
                efficiencyContext?.processingBonus > 0 &&
                efficiencyContext.efficiencyMultiplier > 0
            ) {
                const processedPerCompletion =
                    efficiencyContext.processingBonus *
                    expectedProcessedItemsWithAbundance(
                        drop,
                        conversion.conversionRatio,
                        gatheringQuantity,
                        efficiencyContext.efficiencyMultiplier,
                        abundance
                    );
                const processedCount = (processedPerCompletion / efficiencyContext.efficiencyMultiplier) * actionCount;
                rawCount = Math.max(0, rawCount - processedCount * conversion.conversionRatio);
                addPriced(conversion.outputItemHrid, processedCount);
            }

            addPriced(drop.itemHrid, rawCount);
        }

        if (!hasAnyPrice) return null;

        return { askExpected, bidExpected, minimum: minimumAsk || minimumBid, minimumAsk, minimumBid };
    }

    /**
     * `count` of one item hrid priced the way `calculateTotalValue` prices an
     * observed drop: openable containers by expected value, everything else at
     * the market's own ask/bid. Coins are handled by callers directly (face value,
     * no lookup needed).
     * @param {string} itemHrid
     * @param {number} count
     * @returns {{ask: number, bid: number, minimumAsk: boolean, minimumBid: boolean}|null} Null when nothing
     *   prices it
     */
    priceExpectedDrop(itemHrid, count) {
        const currency = currencySides(itemHrid);
        if (currency) return { ...currency, ask: currency.ask * count, bid: currency.bid * count };

        const chest = this.chestPricing(itemHrid);
        if (chest) {
            const value = chest.value * count;
            return { ask: value, bid: value, minimumAsk: chest.minimum, minimumBid: chest.minimum };
        }

        const prices = getItemPrices(itemHrid, 0);
        if (!prices) return null;
        const missing = this.missingDropSides(itemHrid, 0, prices);
        return {
            ask: (prices.ask || 0) * count,
            bid: (prices.bid || 0) * count,
            minimumAsk: missing.ask,
            minimumBid: missing.bid,
        };
    }

    /**
     * Pick a display color for a patient/instant profit pair (one figure is passed as both).
     * @param {number} askProfit - The patient figure
     * @param {number} bidProfit - The instant figure
     * @returns {string} CSS color
     */
    getProfitColor(askProfit, bidProfit) {
        if (bidProfit >= 0) return config.COLOR_PROFIT;
        if (askProfit < 0) return config.COLOR_LOSS;
        return config.COLOR_GOLD;
    }

    /**
     * Calculate average time per action
     * @param {string} startTime - ISO start time
     * @param {string} endTime - ISO end time
     * @param {number} actionCount - Number of actions
     * @returns {number} Average time in seconds, or 0 if invalid
     */
    calculateAverageTime(startTime, endTime, actionCount) {
        if (!startTime || !endTime || !actionCount || actionCount === 0) {
            return 0;
        }

        const duration = (new Date(endTime) - new Date(startTime)) / 1000;
        if (duration <= 0) return 0;

        return duration / actionCount;
    }

    /**
     * Calculate daily output value
     * @param {number} totalValue - Total value
     * @param {number} durationSeconds - Duration in seconds
     * @returns {number} Daily output value, or 0 if invalid
     */
    calculateDailyOutput(totalValue, durationSeconds) {
        if (!totalValue || !durationSeconds || durationSeconds === 0) {
            return 0;
        }

        return (totalValue * 86400) / durationSeconds;
    }

    /**
     * Whether a run lasted long enough for a 24-hour figure derived from it to be
     * worth reading as a rate.
     *
     * A three-minute entry scaled to a day is multiplied by 480: one lucky rare in
     * those three minutes becomes half a billion a day, and the number reads as a
     * projection rather than the single sample it is. Short runs still show the
     * figure, labelled as an extrapolation rather than a forecast.
     * @param {number} durationSeconds - How long the run actually lasted
     * @returns {boolean}
     */
    isDailyRateMeaningful(durationSeconds) {
        return Number(durationSeconds) >= MIN_DAILY_EXTRAPOLATION_SECONDS;
    }

    /**
     * Format duration for display
     * @param {number} seconds - Duration in seconds
     * @returns {string} Formatted duration string
     */
    formatDuration(seconds) {
        if (seconds === 0 || !seconds) return '—';
        if (seconds < 60) return `${seconds.toFixed(2)}s`;

        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.round(seconds % 60);

        let str = '';
        if (h > 0) str += `${h}h`;
        if (m > 0 || h > 0) str += `${m}m`;
        str += `${s}s`;

        return str;
    }

    /**
     * The "Profit" line of one run, under its total value.
     * @param {Object} logData - Log entry
     * @param {Object} profit - From `takeRunningCosts`
     * @returns {HTMLElement}
     */
    buildProfitLine(logData, profit) {
        const line = document.createElement('div');
        const shown = shownProfit(profit);
        line.style.cssText = `text-align: right; font-weight: bold; color: ${this.getProfitColor(...shown.colorBy)};`;
        line.textContent = `Profit: ${shown.text}`;
        line.title = [shown.title, ...alchemyNotes(logData, profit), ...runningCostNotes(profit.running)].join(' ');
        return line;
    }

    /**
     * The XP line of one run, its skills on hover.
     * @param {Object} logData - Log entry
     * @returns {HTMLElement|null} Null when the run gave no XP
     */
    buildXpLine(logData) {
        const xp = readRunXp(logData);
        if (!xp) return null;
        const line = document.createElement('div');
        line.className = 'mwi-loot-log-xp';
        line.style.cssText = `text-align: right; font-weight: bold; color: ${config.COLOR_INFO};`;
        line.textContent = `XP: ${describeXp(xp.total, xp.perHour)}`;
        const skillMap = dataManager.getInitClientData()?.skillDetailMap;
        line.title = xp.skills
            .map(({ skillHrid, amount, perHour }) => {
                const name = skillMap?.[skillHrid]?.name || skillHrid.split('/').pop();
                return `${name}: ${describeXp(amount, perHour, '')}`;
            })
            .join('\n');
        return line;
    }

    /**
     * A value block holding only the XP line, for a row with no value figures to sit under.
     * @param {HTMLElement} targetDiv - Where to append it
     * @param {Object} logData - Log entry
     */
    injectXpOnly(targetDiv, logData) {
        targetDiv.querySelector('.mwi-loot-log-value')?.remove();
        const line = this.buildXpLine(logData);
        if (!line) return;
        const wrapper = document.createElement('div');
        wrapper.className = 'mwi-loot-log-value';
        wrapper.style.cssText = 'float: right; margin-left: 8px;';
        wrapper.appendChild(line);
        targetDiv.appendChild(wrapper);
    }

    /**
     * Inject expandable total value into second div
     * @param {HTMLElement} secondDiv - Second div element
     * @param {Object} logData - Log data object
     */
    injectTotalValue(secondDiv, logData) {
        // Remove existing value element
        const oldValue = secondDiv.querySelector('.mwi-loot-log-value');
        if (oldValue) oldValue.remove();

        if (!logData) return;
        if (!logData.drops) {
            this.injectXpOnly(secondDiv, logData);
            return;
        }
        const xpLine = this.buildXpLine(logData);

        // Calculate total value
        const total = this.calculateTotalValue(logData.drops);
        const { askTotal, bidTotal, minimum } = total;
        const totalMark = markedPair(formatLargeNumber(askTotal, 1), formatLargeNumber(bidTotal, 1), total);

        // Create wrapper div
        const wrapper = document.createElement('div');
        wrapper.className = 'mwi-loot-log-value';
        wrapper.style.cssText = 'float: right; margin-left: 8px;';

        // Create header (clickable total value line)
        const header = document.createElement('span');
        header.style.cssText = `color: ${config.COLOR_GOLD}; font-weight: bold;`;

        // Profit line (revenue after tax minus what the run used)
        const base = this.calculateProfit(startedRun(logData));
        const profit = base && this.takeRunningCosts(logData, base);

        // A flagged zero is a minimum of nothing real, which is not the same as no data
        if (askTotal === 0 && bidTotal === 0 && !minimum) {
            header.textContent = 'Total Value: —';
            wrapper.appendChild(header);
            // A run that dropped nothing still spent what it spent, priced or not
            if (profit && (profit.askCost || profit.bidCost || profit.unpricedAsk || profit.unpricedBid)) {
                wrapper.appendChild(this.buildProfitLine(logData, profit));
            }
            if (xpLine) wrapper.appendChild(xpLine);
            secondDiv.appendChild(wrapper);
            return;
        }

        header.textContent = `▶ Total Value: ${totalMark.text}`;
        if (totalMark.title) header.title = totalMark.title;
        header.style.cursor = 'pointer';
        wrapper.appendChild(header);

        // A copy affordance for this one session — the same figures the panel shows, as text
        // that pastes straight into a chat message rather than a screenshot.
        const copyButton = document.createElement('button');
        copyButton.className = 'mwi-loot-log-copy';
        copyButton.textContent = '⧉';
        copyButton.title = 'Copy this session — action, items, and totals — as text';
        copyButton.style.cssText =
            'margin-left: 6px; padding: 0 4px; font-size: 11px; line-height: 1.4; cursor: pointer; ' +
            'border-radius: 3px; border: 1px solid rgba(255,255,255,0.25); background: transparent; color: rgba(232,236,245,0.7);';
        copyButton.addEventListener('click', (e) => {
            e.stopPropagation();
            this.copyLootLogSummary(logData, profit, copyButton);
        });
        wrapper.appendChild(copyButton);

        // The same session as one line in the chat box — filled, never sent
        const chatButton = document.createElement('button');
        chatButton.className = 'mwi-loot-log-chat';
        chatButton.textContent = '💬';
        chatButton.title = 'Put this session in the chat box as one line (not sent)';
        chatButton.style.cssText = copyButton.style.cssText;
        chatButton.style.marginLeft = '4px';
        chatButton.addEventListener('click', (e) => {
            e.stopPropagation();
            this.shareLootLogToChat(logData, profit, chatButton);
        });
        wrapper.appendChild(chatButton);
        if (profit) wrapper.appendChild(this.buildProfitLine(logData, profit));
        if (xpLine) wrapper.appendChild(xpLine);

        // Actual-vs-expected line — only available for actions with a static drop table
        // (gathering); combat and production have no comparable per-action baseline here.
        const expected = this.calculateExpectedRunValue(logData.actionHrid, logData.actionCount);
        if (expected && (expected.askExpected > 0 || expected.bidExpected > 0)) {
            const basisExpected = expected.askExpected > 0 ? expected.askExpected : expected.bidExpected;
            // The expectation walks the action's own drop table, so essence and rare-find drops come off this side too
            const fromTable = this.calculateTotalValue(this.dropTableDrops(logData));
            const basisActual = expected.askExpected > 0 ? fromTable.askTotal : fromTable.bidTotal;
            const ratio = signedPercent(((basisActual - basisExpected) / basisExpected) * 100);

            const expectedLine = document.createElement('div');
            expectedLine.style.cssText = 'text-align: right; font-size: 0.9em; color: #aaa;';
            const expectedPair = markedPair(
                formatLargeNumber(expected.askExpected, 1),
                formatLargeNumber(expected.bidExpected, 1),
                expected
            );
            expectedLine.textContent = `Expected main drops: ${expectedPair.text} (`;
            expectedLine.title = [expectedPair.title, 'Essence and rare-find drops are left out of the comparison.']
                .filter(Boolean)
                .join(' ');

            const ratioSpan = document.createElement('span');
            ratioSpan.style.cssText = `color: ${ratio.color}; font-weight: bold;`;
            ratioSpan.textContent = `${ratio.text} of expected`;
            expectedLine.appendChild(ratioSpan);
            expectedLine.appendChild(document.createTextNode(')'));

            wrapper.appendChild(expectedLine);
        }

        // Drop-luck verdict — the expected line's other half. "−12% of
        // expected" cannot say whether that is routine or remarkable; the
        // percentile can, and on a table whose value rides on one rare drop the
        // two answers genuinely differ.
        this.injectDropLuck(wrapper, logData);

        // Create details container (hidden by default)
        const details = this.buildItemBreakdown(logData.drops, profit?.inputs, profit?.running?.lines);
        details.style.display = 'none';
        wrapper.appendChild(details);

        // Toggle on click
        header.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = details.style.display !== 'none';
            details.style.display = isOpen ? 'none' : 'block';
            const text = header.textContent;
            header.textContent = isOpen ? text.replace('▼', '▶') : text.replace('▶', '▼');
        });

        secondDiv.appendChild(wrapper);
    }

    /**
     * The part of a run's drops that {@link calculateExpectedRunValue} expects anything of: the action's drop
     * table and what Processing makes from it.
     * @param {Object} logData - Log entry ({actionHrid, drops})
     * @returns {Object} A drops object
     */
    dropTableDrops(logData) {
        const actionDetail = dataManager.getActionDetails(logData.actionHrid);
        const expected = new Set([
            ...(actionDetail?.dropTable || []).map((drop) => drop.itemHrid),
            ...Object.keys(this.processingConversionsFor(actionDetail)),
        ]);
        return Object.fromEntries(
            Object.entries(logData.drops || {}).filter(([hrid]) => expected.has(hrid.replace(/::\d+$/, '')))
        );
    }

    /**
     * The price the drop-luck model uses for an item, ask side.
     *
     * Mirrors `calculateTotalValue`'s resolution — coins at face value,
     * openable containers at expected value, everything else at market ask —
     * because the distribution and the income measured against it must share
     * one price source or the comparison measures pricing gaps rather than
     * luck. Ask rather than bid to match the basis the Expected line prefers.
     *
     * @param {string} itemHrid - Base item HRID (no enhancement suffix)
     * @returns {number|null} Price in coins, or null when the item has none
     */
    getModelPrice(itemHrid) {
        if (itemHrid === '/items/coin') return 1;

        const currencyValue = resolveCurrencyValue(itemHrid, 'ask');
        if (currencyValue !== null) return currencyValue;

        const chest = this.chestPricing(itemHrid);
        if (chest) return chest.value;

        const ask = getItemPrices(itemHrid, 0)?.ask;
        return ask > 0 ? ask : null;
    }

    /**
     * The action's gathering efficiency context — quantity, efficiency multiplier
     * and Processing chance, the same figures the profit panel reads — cached per
     * action object (`dataManager.getActionDetails` hands back the same instance
     * for the same hrid every time) for the current render pass. A loot-log
     * render calls this for the same handful of actions across hundreds of rows;
     * re-parsing gear and drinks per row is wasted work `getActionEfficiencyContext`
     * does not do cheaply. The action object never changes, but gear, drinks,
     * achievements and buffs do, so the cache itself is reset at the start of
     * every render pass (`_resetGatheringContextCache`) rather than kept for the
     * instance's whole life — otherwise a loadout change made between two loot
     * log updates would never be read again.
     * @param {Object} actionDetail - The action's `actionDetailMap` entry
     * @returns {{totalGathering: number, efficiencyMultiplier: number, processingBonus: number}|null}
     *   Null for a non-gathering action or when it cannot be read
     */
    _gatheringEfficiencyContext(actionDetail) {
        if (!GATHERING_TYPES.includes(actionDetail?.type)) return null;
        if (this._gatheringContextCache.has(actionDetail)) return this._gatheringContextCache.get(actionDetail);

        let result = null;
        try {
            const gameData = dataManager.getInitClientData?.();
            if (gameData) {
                const context = getActionEfficiencyContext(actionDetail, { gameData });
                result = {
                    totalGathering: context.totalGathering || 0,
                    efficiencyMultiplier: context.efficiencyMultiplier || 1,
                    processingBonus: context.processingBonus || 0,
                    abundance: context.abundance || 0,
                };
            }
        } catch (error) {
            console.error('[LootLogStats] Reading gathering efficiency context failed:', error);
        }
        this._gatheringContextCache.set(actionDetail, result);
        return result;
    }

    /**
     * Drop the per-action gathering-efficiency cache so the next read picks up
     * the character's current loadout rather than whatever it was at the last
     * render pass. Called at the start of every entry point that (re)draws the
     * loot log: a `loot_log_updated` wave, a full pass over the visible rows
     * (`processVisibleRows`, also run when the stats overlay is switched on),
     * and a history-panel rebuild (`renderHistoricalEntries`) — a gear, drink,
     * achievement or buff change made between two of those is otherwise invisible
     * for the rest of the page's life, since the action object the cache keys on
     * never itself changes.
     *
     * `_processingConversions`'s own cache is untouched here: it depends only on
     * `actionDetailMap`, which is static once game data loads, not on the
     * character's loadout.
     */
    _resetGatheringContextCache() {
        this._gatheringContextCache = new WeakMap();
    }

    /**
     * The gathering quantity the current character gathers this action at, as a
     * decimal — the same total the action panel's profit uses. A loot log entry
     * does not record what the run was played under, so this is today's figure;
     * without it every buffed run (the community buff alone is +20%) reads high.
     * @param {Object} actionDetail - The action's `actionDetailMap` entry
     * @returns {number} 0 for a non-gathering action or when it cannot be read
     */
    gatheringQuantityFor(actionDetail) {
        return this._gatheringEfficiencyContext(actionDetail)?.totalGathering || 0;
    }

    /**
     * The talisman Abundance chance (a gathered count tripled) the current character gathers this action at.
     * Like the gathering quantity it is today's figure, used on the expected side only.
     * @param {Object} actionDetail - The action's `actionDetailMap` entry
     * @returns {number} Chance as a decimal; 0 for a non-gathering action or when it cannot be read
     */
    abundanceFor(actionDetail) {
        return this._gatheringEfficiencyContext(actionDetail)?.abundance || 0;
    }

    /**
     * `processingConversions()` over the current game data, computed once and
     * reused for as long as `actionDetailMap` keeps the same identity (stable once
     * game data is loaded) — it scans every recipe in every production skill, and
     * is otherwise repeated once per rendered loot-log row.
     * @returns {Map<string, {outputItemHrid: string, conversionRatio: number}>}
     */
    _processingConversions() {
        const actionDetailMap = dataManager.getInitClientData?.()?.actionDetailMap;
        if (this._processingConversionsCache.source !== actionDetailMap) {
            this._processingConversionsCache = { source: actionDetailMap, map: processingConversions(actionDetailMap) };
        }
        return this._processingConversionsCache.map;
    }

    /**
     * What Processing Tea can turn this action's drops into: processed item hrid
     * → the raw item and how many of it one takes. Read off `processingConversions`
     * (the same cheesesmithing/crafting/tailoring recipe scan gathering-profit.js
     * uses), reshaped from raw → processed to processed → raw for the drop model's
     * lookup by observed item.
     * @param {Object} actionDetail - The action's `actionDetailMap` entry
     * @returns {Object<string, {rawHrid: string, ratio: number}>}
     */
    processingConversionsFor(actionDetail) {
        const result = {};
        const raws = new Set((actionDetail?.dropTable || []).map((drop) => drop.itemHrid));
        if (!raws.size) return result;

        const conversions = this._processingConversions();
        for (const [rawHrid, conversion] of conversions) {
            if (raws.has(rawHrid) && conversion.conversionRatio > 0) {
                result[conversion.outputItemHrid] = { rawHrid, ratio: conversion.conversionRatio };
            }
        }
        return result;
    }

    /**
     * Bind a log entry to the gathering drop model.
     *
     * Null carries the model's own floors through — no completed actions, no
     * static drop table (production, combat, alchemy), or nothing in the table
     * with a price means no verdict rather than a made-up one.
     *
     * @param {Object} logData - Log entry ({actionHrid, actionCount, drops})
     * @returns {{session: Object, income: number}|null}
     */
    buildLuckReading(logData) {
        if (!logData?.drops) return null;

        const actionDetail = dataManager.getActionDetails(logData.actionHrid);
        const gatheringQuantity = this.gatheringQuantityFor(actionDetail);
        const abundance = this.abundanceFor(actionDetail);
        const session = buildGatheringSession({
            actionDetail,
            actionCount: logData.actionCount,
            priceOf: (itemHrid) => this.getModelPrice(itemHrid),
            gatheringQuantity,
            abundance,
            processedFrom: this.processingConversionsFor(actionDetail),
        });
        if (!session) return null;

        return { session, income: gatheringLootValue(session, logData.drops), gatheringQuantity, abundance };
    }

    /**
     * Copy one session's summary to the clipboard, flashing the button to say whether it landed.
     * @param {Object} logData - The loot log entry the button sits next to
     * @param {Object|null} profit - From `calculateProfit`
     * @param {HTMLElement} button - The button clicked, for feedback
     */
    async copyLootLogSummary(logData, profit, button) {
        const text = buildLootLogSummaryText(logData, {
            itemInfo: (baseHrid) => this.resolveItemPricing(baseHrid),
            actionName: (actionHrid) => this.getActionName(actionHrid),
            profit,
        });
        if (!text) return;

        try {
            await navigator.clipboard.writeText(text);
            this.flashCopyButton(button, '✓');
        } catch (error) {
            // A clipboard that refuses is not a reason to lose the summary
            console.error('[LootLogStats] Copying the session summary failed:', error);
            console.log(text);
            this.flashCopyButton(button, '⚠');
        }
    }

    /**
     * Put one session in the chat box as a single line; copy it when chat is hidden.
     * @param {Object} logData - The loot log entry the button sits next to
     * @param {Object|null} profit - From `calculateProfit`
     * @param {HTMLElement} button - The button clicked, for feedback
     * @returns {Promise<string>} Where the line went: 'chat' | 'clipboard' | 'failed'
     */
    async shareLootLogToChat(logData, profit, button) {
        const text = buildLootLogChatLine(logData, {
            itemInfo: (baseHrid) => this.resolveItemPricing(baseHrid),
            actionName: (actionHrid) => this.getActionName(actionHrid),
            profit,
            luckPercentile: this.dropLuckPercentile(logData),
            // Text already typed in the box shares the limit, so drops are
            // named fewer before the fill has to cut the line mid-word
            maxBytes: chatBudgetBytes(),
        });
        if (!text) return 'failed';

        const { outcome, trimmed, chatFull } = await fillChatOrCopy(text, { logPrefix: 'LootLogStats' });
        this.flashCopyButton(button, outcome === 'failed' ? '⚠' : '✓');
        if (outcome !== 'chat' || trimmed) {
            showToast(describeChatFill(outcome, null, trimmed, chatFull), {
                kind: outcome === 'failed' ? 'error' : 'info',
            });
        }
        return outcome;
    }

    /**
     * The entry's drop-luck percentile, when the loot log shows one.
     * @param {Object} logData
     * @returns {number|null}
     */
    dropLuckPercentile(logData) {
        try {
            if (!config.getSetting('lootLogDropLuck')) return null;
            const reading = this.buildLuckReading(logData);
            return reading ? this.luckPercentileFor(reading, logData) : null;
        } catch (error) {
            console.error('[LootLogStats] Drop luck for chat failed:', error);
            return null;
        }
    }

    /**
     * A reading's percentile, through the session cache the luck line fills.
     * @param {Object} reading - From `buildLuckReading`
     * @param {Object} logData
     * @returns {number}
     */
    luckPercentileFor(reading, logData) {
        // Gathering quantity is read live, not stored on the entry, so the same
        // action/count/income can carry a different distribution than the last
        // time this was cached (gear or drinks changed while the panel stayed open)
        const key = `${logData.actionHrid}|${logData.actionCount}|${Math.round(reading.income)}|${reading.gatheringQuantity || 0}|${reading.abundance || 0}`;
        let percentile = this.luckCache.get(key);
        if (percentile !== undefined) {
            // Least recently used last: a hit moves the key to the end of the Map's order
            this.luckCache.delete(key);
            this.luckCache.set(key, percentile);
            return percentile;
        }
        percentile = gatheringSessionLuck(reading.session, reading.income).percentile;
        // Prices move and entries churn; the cache is a session-length convenience, not a store.
        // The oldest-used entry is evicted, so a list longer than the cap keeps its recent rows
        // rather than being wiped and recomputed whole on every redraw
        if (this.luckCache.size >= LUCK_CACHE_MAX) this.luckCache.delete(this.luckCache.keys().next().value);
        this.luckCache.set(key, percentile);
        return percentile;
    }

    /**
     * @param {HTMLElement} button
     * @param {string} text - What it should say for a moment
     */
    flashCopyButton(button, text) {
        // The resting label is taken once: a second click inside the flash
        // would otherwise read the flash mark as the label to restore
        button.dataset.label ??= button.textContent;
        button.textContent = text;
        clearTimeout(button._flashTimer);
        button._flashTimer = setTimeout(() => {
            if (button.isConnected) button.textContent = button.dataset.label;
        }, 1200);
    }

    /**
     * Add the drop-luck line to a loot entry's value block.
     *
     * The placeholder goes in synchronously and the transform runs off a
     * timeout, as the combat verdict does — the inversion is milliseconds per
     * entry but a loot log holds many entries, and none of them should stall
     * the injection pass.
     *
     * @param {HTMLElement} wrapper - The `.mwi-loot-log-value` block
     * @param {Object} logData - Log entry ({actionHrid, actionCount, drops})
     */
    injectDropLuck(wrapper, logData) {
        if (!config.getSetting('lootLogDropLuck')) return;

        const reading = this.buildLuckReading(logData);
        if (!reading) return;

        const line = document.createElement('div');
        line.className = 'mwi-loot-log-luck';
        line.style.cssText = 'text-align: right; font-size: 0.9em; color: #aaa;';
        line.textContent = 'Drop luck: working it out…';
        wrapper.appendChild(line);

        this.timerRegistry.scheduleTimeout(() => this.fillInDropLuck(line, reading, logData), 0);
    }

    /**
     * Replace the placeholder with the verdict, or remove it if there is none.
     * @param {HTMLElement} line - The row to fill in
     * @param {Object} reading - From `buildLuckReading`
     * @param {Object} logData - The entry the reading came from, for the cache key
     */
    fillInDropLuck(line, reading, logData) {
        try {
            const percentile = this.luckPercentileFor(reading, logData);

            const { text, tone } = describeRunLuck(percentile);
            const color = { lucky: config.COLOR_PROFIT, unlucky: config.COLOR_LOSS, normal: '#aaa' }[tone];

            line.style.color = color;
            line.textContent = `Drop luck: ${text}`;
            line.title = [
                `Value of ${numberFormatter(logData.actionCount)} actions' drops, against every outcome ` +
                    'those actions could have had. 50 is typical; 5 means nineteen runs in twenty do better.',
                'Drops with no market price are left out of both sides.',
                "Essence and rare-find drops are not in the action's own drop table, so they are left out of " +
                    'both sides too. Counts use your current gathering quantity; processed items count as the ' +
                    'raw items they were made from.',
            ].join('\n');
        } catch (error) {
            console.error('[LootLogStats] Drop luck calculation failed:', error);
            line.remove();
        }
    }

    /**
     * Build item breakdown table for the expandable details
     * @param {Object} drops - Drops object { [itemHrid]: count, ... }
     * @param {Array<Object>} [inputs] - Consumed inputs [{hrid, name, count, askTotal, bidTotal}]
     * @param {Array<Object>} [running] - Lines of `runningCosts`
     * @returns {HTMLElement} Details container element
     */
    buildItemBreakdown(drops, inputs, running) {
        const container = document.createElement('div');
        container.style.cssText = `
            clear: both;
            margin-top: 4px;
            padding: 4px 0;
            border-top: 1px solid rgba(255, 255, 255, 0.1);
            font-weight: normal;
            font-size: 0.9em;
        `;

        // Build item rows with calculated values
        const items = [];
        for (const [hrid, count] of Object.entries(drops)) {
            const baseHrid = hrid.replace(/::\d+$/, '');
            const { name, askPerItem, bidPerItem, minimum, minimumAsk, minimumBid, guess } =
                this.resolveItemPricing(hrid);

            items.push({
                hrid: baseHrid,
                name,
                count,
                askPerItem,
                bidPerItem,
                askTotal: askPerItem * count,
                bidTotal: bidPerItem * count,
                minimum,
                minimumAsk,
                minimumBid,
                guess,
            });
        }

        // Sort by ask total descending; a drop only the bid prices is ranked by that, not as worth nothing
        items.sort((a, b) => (b.askTotal || b.bidTotal) - (a.askTotal || a.bidTotal));

        // Build rows
        for (const item of items) {
            const row = document.createElement('div');
            row.style.cssText = `
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 2px 0;
                white-space: nowrap;
            `;

            // Item icon
            const icon = this.createItemIcon(item.hrid, 16);
            if (icon) {
                row.appendChild(icon);
            }

            // Item name
            const nameSpan = document.createElement('span');
            nameSpan.textContent = item.name;
            nameSpan.style.cssText = `
                color: #fff;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                flex-shrink: 1;
            `;
            row.appendChild(nameSpan);

            // Quantity
            const qtySpan = document.createElement('span');
            qtySpan.textContent = `×${numberFormatter(item.count)}`;
            qtySpan.style.cssText = `color: #aaa; flex-shrink: 0;`;
            row.appendChild(qtySpan);

            // Spacer
            const spacer = document.createElement('span');
            spacer.style.cssText = 'flex: 1;';
            row.appendChild(spacer);

            // Stack total ask/bid
            const totalSpan = document.createElement('span');
            totalSpan.style.cssText = `color: ${config.COLOR_GOLD}; flex-shrink: 0; text-align: right;`;

            if (item.askTotal > 0 || item.bidTotal > 0 || item.minimum) {
                const itemMark = markedPair(
                    formatLargeNumber(item.askTotal, 1),
                    formatLargeNumber(item.bidTotal, 1),
                    item
                );
                totalSpan.textContent = itemMark.text;
                if (itemMark.title) totalSpan.title = itemMark.title;
            } else {
                totalSpan.textContent = '—';
            }
            row.appendChild(totalSpan);

            container.appendChild(row);
        }

        // What the run used (shown as negative costs): its own materials, then what else it cost
        this.appendCostRows(container, 'Inputs consumed', inputs);
        this.appendCostRows(container, 'Running costs', running);

        return container;
    }

    /**
     * One titled block of cost rows in the breakdown. A line marked `estimated` leads with `~`, and a negative
     * total is money saved. Each pair reads patient/instant, as the drops and the profit do: a patient buy fills on
     * the bid, so the columns add up straight down.
     * @param {HTMLElement} container - The breakdown
     * @param {string} title - The block's heading
     * @param {Array<Object>} [lines] - [{hrid, name, count, askTotal, bidTotal, estimated}]
     */
    appendCostRows(container, title, lines) {
        if (!lines?.length) return;

        const divider = document.createElement('div');
        divider.style.cssText = `
            margin-top: 4px;
            padding: 2px 0;
            border-top: 1px solid rgba(255, 255, 255, 0.1);
            color: #888;
            font-size: 0.9em;
        `;
        divider.textContent = title;
        divider.title = 'Bought with your own buy orders / bought from sellers right away';
        container.appendChild(divider);

        for (const line of lines) {
            const row = document.createElement('div');
            row.style.cssText = `
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 2px 0;
                white-space: nowrap;
            `;

            const icon = this.createItemIcon(line.hrid, 16);
            if (icon) row.appendChild(icon);

            const nameSpan = document.createElement('span');
            nameSpan.textContent = line.estimated ? `~${line.name}` : line.name;
            nameSpan.style.cssText = `
                color: #fff;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                flex-shrink: 1;
            `;
            row.appendChild(nameSpan);

            if (line.count !== null) {
                const qtySpan = document.createElement('span');
                // A short run drinks a fraction of a tea, which must not read as none
                const digits = Number.isInteger(line.count) || line.count >= 100 ? 0 : line.count < 1 ? 2 : 1;
                qtySpan.textContent = `×${numberFormatter(line.count, digits)}`;
                qtySpan.style.cssText = 'color: #aaa; flex-shrink: 0;';
                row.appendChild(qtySpan);
            }

            const spacer = document.createElement('span');
            spacer.style.cssText = 'flex: 1;';
            row.appendChild(spacer);

            const saved = line.askTotal < 0 || line.bidTotal < 0;
            const sign = saved ? '+' : '−';
            const costSpan = document.createElement('span');
            costSpan.style.cssText = `color: ${saved ? config.COLOR_PROFIT : config.COLOR_LOSS}; flex-shrink: 0; text-align: right;`;
            if (line.askTotal || line.bidTotal) {
                costSpan.textContent = `${sign}${formatLargeNumber(Math.abs(line.bidTotal), 1)}/${sign}${formatLargeNumber(Math.abs(line.askTotal), 1)}`;
            } else {
                costSpan.textContent = '—';
            }
            row.appendChild(costSpan);

            container.appendChild(row);
        }
    }

    /**
     * How one item is named and priced, the same way everywhere.
     *
     * Coins at face value, openable containers at their expected value,
     * everything else at the market — the resolution `buildItemBreakdown` has
     * always used, pulled out so the CSV export prices a drop identically to
     * the row on screen.
     *
     * @param {string} hrid - Item HRID, with its `::level` suffix for an enhanced drop (priced at that level)
     * @returns {{name: string, askPerItem: number, bidPerItem: number, minimum: boolean, minimumAsk: boolean,
     *   minimumBid: boolean, guess: boolean}} `minimumAsk`/`minimumBid`: a chest valued on its real-priced
     *   contents alone, or that side's price is missing (see `missingDropSides`); `minimum`: either;
     *   `guess`: a dungeon token priced from the game's value map
     */
    resolveItemPricing(hrid) {
        const baseHrid = hrid.replace(/::\d+$/, '');
        const level = enhancementLevelOf(hrid);
        if (baseHrid === '/items/coin') {
            return {
                name: 'Coins',
                askPerItem: 1,
                bidPerItem: 1,
                minimum: false,
                minimumAsk: false,
                minimumBid: false,
                guess: false,
            };
        }

        const itemDetails = dataManager.getItemDetails(baseHrid);
        const name = itemDetails?.name || baseHrid.split('/').pop().replace(/_/g, ' ');
        let askPerItem = 0;
        let bidPerItem = 0;
        let missing = { ask: false, bid: false };
        let guess = false;
        // Priced by a currency rule or by its contents: neither falls back to a market price
        let resolved = false;

        const currency = currencySides(baseHrid);
        if (currency) {
            askPerItem = currency.ask;
            bidPerItem = currency.bid;
            missing = { ask: currency.minimumAsk, bid: currency.minimumBid };
            guess = isCurrencyValueGuessed(baseHrid, 'ask') || isCurrencyValueGuessed(baseHrid, 'bid');
            resolved = true;
        }

        // Check for openable containers — use expected value. A chest holding a guessed price is valued on its
        // real-priced contents, which may be 0: that is a flagged minimum, not a reason to read the chest's
        // own market price
        if (!resolved) {
            const chest = this.chestPricing(baseHrid);
            if (chest) {
                askPerItem = chest.value;
                bidPerItem = chest.value;
                missing = { ask: chest.minimum, bid: chest.minimum };
                resolved = true;
            }
        }

        // Fall back to market prices
        let assumed = false;
        if (!resolved && askPerItem === 0 && bidPerItem === 0) {
            const prices = getItemPrices(baseHrid, level);
            const unsold = this.untradableDrop(baseHrid, level, prices);
            if (unsold?.none) {
                missing = { ask: unsold.cape, bid: unsold.cape };
            } else if (unsold) {
                ({ ask: askPerItem, bid: bidPerItem } = unsold);
                assumed = true;
            } else if (prices) {
                askPerItem = prices.ask || 0;
                bidPerItem = prices.bid || 0;
            }
            // A missing price is not worth an exact 0
            if (!unsold) missing = this.missingDropSides(baseHrid, level, prices);
        }

        return {
            name,
            askPerItem,
            bidPerItem,
            minimum: missing.ask || missing.bid,
            minimumAsk: missing.ask,
            minimumBid: missing.bid,
            guess,
            ...(assumed && { assumed }),
        };
    }

    /**
     * Create an SVG item icon element
     * @param {string} itemHrid - Item HRID
     * @param {number} size - Icon size in pixels
     * @returns {SVGElement|null} SVG element or null if sprite URL unavailable
     */
    createItemIcon(itemHrid, size) {
        const spriteUrl = this.getItemsSpriteUrl();
        if (!spriteUrl) return null;

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.style.flexShrink = '0';

        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        const iconName = itemHrid.split('/').pop();
        use.setAttribute('href', `${spriteUrl}#${iconName}`);
        svg.appendChild(use);

        return svg;
    }

    /**
     * Get the items sprite URL (cached after first lookup)
     * @returns {string|null} Sprite URL or null
     */
    getItemsSpriteUrl() {
        if (!this.itemsSpriteUrl) {
            const el = document.querySelector('use[href*="items_sprite"]');
            if (el) {
                const href = el.getAttribute('href');
                this.itemsSpriteUrl = href ? href.split('#')[0] : null;
            }
        }
        return this.itemsSpriteUrl;
    }

    /**
     * Inject average time, profit per hour and daily output into third div
     * @param {HTMLElement} thirdDiv - Third div element
     * @param {Object} logData - Log data object
     */
    injectTimeAndDailyOutput(thirdDiv, logData) {
        // Remove existing spans
        thirdDiv.querySelector('.mwi-loot-log-avgtime')?.remove();
        thirdDiv.querySelector('.mwi-loot-log-rates')?.remove();

        if (!logData) return;

        // Calculate duration
        const duration = runSeconds(logData);

        // Calculate average time
        const avgTime = this.calculateAverageTime(logData.startTime, logData.endTime, logData.actionCount);

        // Create average time span
        const avgTimeSpan = document.createElement('span');
        avgTimeSpan.className = 'mwi-loot-log-avgtime';
        avgTimeSpan.textContent = `⏱${this.formatDuration(avgTime)}`;
        avgTimeSpan.style.marginRight = '16px';
        avgTimeSpan.style.marginLeft = '2ch';
        avgTimeSpan.style.color = config.COLOR_INFO;
        avgTimeSpan.style.fontWeight = 'bold';
        thirdDiv.appendChild(avgTimeSpan);

        // One floated block, so the lines keep their order
        const rates = document.createElement('div');
        rates.className = 'mwi-loot-log-rates';
        rates.style.cssText = 'float: right; margin-left: 8px; max-width: 100%; text-align: right; font-weight: bold;';
        const [hourlyProfit, dailyProfit] = this.buildProfitRates(logData, duration);
        rates.appendChild(hourlyProfit);

        // Calculate total value for daily output
        const total = this.calculateTotalValue(logData.drops);
        const { askTotal, bidTotal, minimum } = total;
        const dayValueAsk = this.calculateDailyOutput(askTotal, duration);
        const dayValueBid = this.calculateDailyOutput(bidTotal, duration);

        // Create daily output line
        const dayValueLine = document.createElement('div');
        dayValueLine.className = 'mwi-loot-log-day-value';

        const rateIsMeaningful = this.isDailyRateMeaningful(duration);
        // Below the threshold the figure is what this short run would come to if it kept up,
        // which is a different claim from what a day actually looks like — so it says so
        const rateSuffix = rateIsMeaningful ? '' : ' (at this rate)';
        const rateTitle = rateIsMeaningful
            ? ''
            : `Extrapolated from ${Math.round(duration)}s of activity — too short to be a daily rate`;

        // A run with no duration has no rate, flagged or not
        if (!(duration > 0) || (dayValueAsk === 0 && dayValueBid === 0 && !minimum)) {
            dayValueLine.textContent = 'Daily Output: —';
        } else {
            const dayMark = markedPair(formatLargeNumber(dayValueAsk, 1), formatLargeNumber(dayValueBid, 1), total);
            dayValueLine.textContent = `Daily Output: ${dayMark.text}` + rateSuffix;
            const dayTitle = [dayMark.title, rateTitle].filter(Boolean).join(' ');
            if (dayTitle) dayValueLine.title = dayTitle;
        }

        dayValueLine.style.color = config.COLOR_GOLD;
        rates.append(dayValueLine, dailyProfit);
        thirdDiv.appendChild(rates);
    }

    /**
     * The profit per hour and per day lines of one run (after tax and what it used), or why there is none.
     * @param {Object} logData - Log entry
     * @param {number} duration - How long the run took, in seconds
     * @returns {[HTMLElement, HTMLElement]} The hourly line, then the daily one
     */
    buildProfitRates(logData, duration) {
        const base = this.profitOrReason(startedRun(logData));
        let profit = base && !base.unknown ? this.takeRunningCosts(logData, base) : base;
        // A fight with nothing finished and no record of its food has no figure, rather than a profit of 0
        if (!logData.actionCount && ['none', 'thin'].includes(profit?.running?.usage.fight?.state)) {
            profit = { unknown: runningCostNotes(profit.running)[0] };
        }
        return [
            this.buildProfitRate(logData, duration, profit, { name: 'Hourly', per: 'hour', seconds: 3600 }),
            this.buildProfitRate(logData, duration, profit, { name: 'Daily', per: 'day', seconds: 86400 }),
        ];
    }

    /**
     * One rate line of {@link buildProfitRates}.
     * @param {Object} logData - Log entry
     * @param {number} duration - How long the run took, in seconds
     * @param {Object|null} profit - The run's profit after its running costs, or `{unknown}` with the reason
     * @param {{name: string, per: string, seconds: number}} period - Its label, class name and length
     * @returns {HTMLElement}
     */
    buildProfitRate(logData, duration, profit, { name, per, seconds }) {
        const line = document.createElement('div');
        line.className = `mwi-loot-log-${per}-profit`;
        if (!profit || profit.unknown || !(duration > 0)) {
            line.textContent = `${name} Profit: —`;
            line.title =
                duration > 0
                    ? profit?.unknown || 'What this action used is not known.'
                    : 'This run has no duration, so no rate.';
            return line;
        }

        const shown = shownProfit(profit, { scale: seconds / duration });
        const short = !this.isDailyRateMeaningful(duration);
        line.textContent = `${name} Profit: ${shown.text}` + (short ? ' (at this rate)' : '');

        const notes = [shown.title];
        if (short) notes.push(`Extrapolated from ${Math.round(duration)}s of activity — too short to be a rate.`);
        notes.push(...alchemyNotes(logData, profit));
        const taken = runningCostNotes(profit.running);
        // The line is a rate; the amounts are the run's
        if (profit.running.lines.length) notes.push('Amounts below are for the whole run.');
        notes.push(...taken);
        line.title = notes.join(' ');
        line.style.color = this.getProfitColor(...shown.colorBy);
        return line;
    }

    /**
     * Render historical entries below native loot log entries
     */
    async renderHistoricalEntries() {
        this._resetGatheringContextCache();
        const container = document.querySelector('.LootLogPanel_actionLoots__3oTid');
        if (!container) return;

        // Remove existing historical section
        const existing = container.querySelector('.mwi-loot-log-history');
        if (existing) existing.remove();

        if (!this.currentLootLogData) return;

        // Build set of current IDs
        const currentIds = new Set(this.currentLootLogData.map(lootEntryIdentity));

        // Get historical entries not in current set
        const gen = ++this.historyRenderGen;
        const characterId = dataManager.getCurrentCharacterId?.();
        const [historicalEntries] = await Promise.all([
            lootLogHistory.getHistoricalEntries(currentIds),
            this.loadFights(),
        ]);
        // A newer render, or history switched off, while the read was in flight
        if (gen !== this.historyRenderGen || !this.historyEnabled || !container.isConnected) return;
        if (dataManager.getCurrentCharacterId?.() !== characterId) return;
        this._historyEntries = { characterId, entries: historicalEntries };
        if (historicalEntries.length === 0) return;

        // Create separator
        const separator = document.createElement('div');
        separator.style.cssText = `
            text-align: center;
            padding: 8px 0;
            margin-top: 8px;
            border-top: 1px solid rgba(96, 165, 250, 0.3);
            color: rgba(96, 165, 250, 0.7);
            font-size: 0.85em;
        `;
        separator.textContent = `— Historical Entries (${historicalEntries.length}) —`;

        // Create wrapper
        const wrapper = document.createElement('div');
        wrapper.className = 'mwi-loot-log-history';
        wrapper.appendChild(separator);
        wrapper.appendChild(this.buildCsvExportBar());

        // Render as many as were already showing before this rebuild.
        //
        // This section is torn down and rebuilt from scratch on every call —
        // including the one 200ms after each `loot_log_updated` message, which
        // during a fast action can be every few seconds — and resetting to the
        // first batch every time would collapse a "Show more" expansion the
        // user just made almost as soon as they made it.
        const targetCount = Math.min(
            historicalEntries.length,
            Math.max(this.historicalBatchSize, this.historicalRendered)
        );
        const batch = historicalEntries.slice(0, targetCount);
        withSharedActionContexts(() => {
            for (const entry of batch) {
                const el = this.renderHistoricalEntry(entry);
                if (el) wrapper.appendChild(el);
            }
        });
        this.historicalRendered = batch.length;

        // "Show more" button if there is more to show — measured against what
        // was just rendered, not against one batch. Once the rendered count
        // persists across rebuilds, a fully expanded list still has more
        // entries than a batch, and gating on the batch put the button back on
        // every rebuild reading "Show more (0 remaining)".
        if (historicalEntries.length > this.historicalRendered) {
            const showMoreBtn = document.createElement('button');
            showMoreBtn.className = 'mwi-loot-log-history-more';
            showMoreBtn.textContent = `Show more (${historicalEntries.length - this.historicalRendered} remaining)`;
            showMoreBtn.style.cssText = `
                display: block;
                width: 100%;
                margin-top: 8px;
                padding: 6px;
                background: rgba(96, 165, 250, 0.1);
                border: 1px solid rgba(96, 165, 250, 0.3);
                border-radius: 4px;
                color: rgba(96, 165, 250, 0.8);
                cursor: pointer;
                font-size: 0.85em;
            `;
            showMoreBtn.addEventListener('click', () => {
                const nextBatch = historicalEntries.slice(
                    this.historicalRendered,
                    this.historicalRendered + this.historicalBatchSize
                );
                withSharedActionContexts(() => {
                    for (const entry of nextBatch) {
                        const el = this.renderHistoricalEntry(entry);
                        if (el) wrapper.insertBefore(el, showMoreBtn);
                    }
                });
                this.historicalRendered += nextBatch.length;
                const remaining = historicalEntries.length - this.historicalRendered;
                if (remaining <= 0) {
                    showMoreBtn.remove();
                } else {
                    showMoreBtn.textContent = `Show more (${remaining} remaining)`;
                }
            });
            wrapper.appendChild(showMoreBtn);
        }

        container.appendChild(wrapper);
    }

    /**
     * An Export CSV bar for the loot log, current and historical sessions both.
     *
     * Built only from `renderHistoricalEntries`, which has already established
     * there are entries to write. The rows are gathered at click time rather
     * than render time, so an export taken an hour after the panel was drawn
     * carries the sessions recorded since.
     *
     * @returns {HTMLElement} The bar
     */
    buildCsvExportBar() {
        const bar = document.createElement('div');
        bar.dataset.csvExport = 'loot-log';
        bar.style.cssText = 'display: flex; justify-content: flex-end; margin: 4px 0;';

        const button = document.createElement('button');
        button.textContent = 'Export CSV';
        button.title = 'Save every logged session as a spreadsheet — one row per item per session, raw numbers.';
        button.style.cssText = `
            padding: 2px 8px;
            background: rgba(96, 165, 250, 0.1);
            border: 1px solid rgba(96, 165, 250, 0.3);
            border-radius: 4px;
            color: rgba(96, 165, 250, 0.8);
            cursor: pointer;
            font-size: 0.85em;
        `;
        button.addEventListener('click', async () => {
            try {
                const current = this.currentLootLogData || [];
                const currentIds = new Set(current.map(lootEntryIdentity));
                const historical = await lootLogHistory.getHistoricalEntries(currentIds);
                const rows = buildLootLogRows([...current, ...historical], {
                    itemInfo: (baseHrid) => this.resolveItemPricing(baseHrid),
                    actionName: (actionHrid) => this.getActionName(actionHrid),
                });
                if (!rows.length) return;
                downloadCsv(csvFilename('loot-log'), toCsv(rows, LOOT_LOG_CSV_COLUMNS));
            } catch (error) {
                console.error('[LootLogStats] CSV export failed:', error);
            }
        });

        bar.appendChild(button);
        return bar;
    }

    /**
     * Render a single historical loot log entry matching native styling
     * @param {Object} entry - Historical log entry from storage
     * @returns {HTMLElement|null}
     */
    renderHistoricalEntry(entry) {
        if (!entry) return null;

        // Skip enhancing entries
        if (entry.actionHrid === '/actions/enhancing/enhance') return null;

        const entryEl = document.createElement('div');
        entryEl.className = 'mwi-loot-log-history-entry';
        entryEl.style.cssText = `
            border-left: 3px solid rgba(96, 165, 250, 0.3);
            opacity: 0.9;
            padding: 8px 8px 8px 12px;
            margin-top: 8px;
            position: relative;
            background: rgba(28, 33, 40, 0.8);
            border-radius: 8px;
        `;

        // Delete button (red X)
        const deleteBtn = document.createElement('span');
        deleteBtn.textContent = '✕';
        deleteBtn.style.cssText = `
            position: absolute;
            top: 4px;
            right: 8px;
            color: rgba(239, 68, 68, 0.6);
            cursor: pointer;
            font-size: 14px;
            line-height: 1;
            padding: 2px 4px;
            border-radius: 3px;
        `;
        deleteBtn.addEventListener('mouseenter', () => {
            deleteBtn.style.color = 'rgba(239, 68, 68, 1)';
            deleteBtn.style.background = 'rgba(239, 68, 68, 0.1)';
        });
        deleteBtn.addEventListener('mouseleave', () => {
            deleteBtn.style.color = 'rgba(239, 68, 68, 0.6)';
            deleteBtn.style.background = 'none';
        });
        deleteBtn.addEventListener('click', async () => {
            await this.deleteHistoricalEntry(entry);
            entryEl.remove();
            // Update separator count
            const wrapper = document.querySelector('.mwi-loot-log-history');
            if (wrapper) {
                const sep = wrapper.querySelector('div');
                const remaining = wrapper.querySelectorAll('.mwi-loot-log-history-entry').length;
                if (remaining === 0) {
                    wrapper.remove();
                } else if (sep) {
                    sep.textContent = `— Historical Entries (${remaining}) —`;
                }
            }
        });
        entryEl.appendChild(deleteBtn);

        // Header row: action icon + "Category - Action Name (count)"
        const headerDiv = document.createElement('div');
        headerDiv.style.cssText = 'display: flex; align-items: center; gap: 6px; margin-bottom: 2px;';

        const actionIcon = this.createActionIcon(entry.actionHrid, 20);
        if (actionIcon) headerDiv.appendChild(actionIcon);

        const actionLabel = document.createElement('span');
        actionLabel.style.cssText = 'font-weight: bold; color: #fff;';
        const category = this.getActionCategory(entry.actionHrid);
        const name = this.getActionName(entry.actionHrid);
        const countStr = entry.actionCount ? ` (${numberFormatter(entry.actionCount)})` : '';
        actionLabel.textContent = category ? `${category} - ${name}${countStr}` : `${name}${countStr}`;
        headerDiv.appendChild(actionLabel);

        entryEl.appendChild(headerDiv);

        // Start Time row + total value
        const timeDiv = document.createElement('div');
        timeDiv.style.cssText = 'margin-bottom: 2px;';

        const startDate = new Date(entry.startTime);
        timeDiv.textContent = `Start Time: ${formatDateTime(startDate)}`;
        entryEl.appendChild(timeDiv);

        this.injectTotalValue(timeDiv, entry);

        // Duration row + avg time + daily output
        const durationDiv = document.createElement('div');
        durationDiv.style.cssText = 'margin-bottom: 6px;';

        if (entry.startTime && entry.endTime) {
            const durationSec = (new Date(entry.endTime) - new Date(entry.startTime)) / 1000;
            durationDiv.textContent = `Duration: ${this.formatDuration(durationSec)}`;
        }
        entryEl.appendChild(durationDiv);

        this.injectTimeAndDailyOutput(durationDiv, entry);

        // Drops grid - large icons with counts below (matching native style)
        if (entry.drops && Object.keys(entry.drops).length > 0) {
            const dropsDiv = document.createElement('div');
            dropsDiv.style.cssText = 'display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px;';

            for (const [hrid, count] of Object.entries(entry.drops)) {
                const baseHrid = hrid.replace(/::\d+$/, '');
                const dropEl = document.createElement('div');
                dropEl.style.cssText = `
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    width: 60px;
                `;

                const icon = this.createItemIcon(baseHrid, 48);
                if (icon) {
                    icon.style.cssText = `
                        width: 48px;
                        height: 48px;
                        background: rgba(255, 255, 255, 0.03);
                        border-radius: 4px;
                        padding: 4px;
                    `;
                    dropEl.appendChild(icon);
                }

                const countEl = document.createElement('span');
                countEl.style.cssText = 'font-size: 0.8em; color: #ccc; margin-top: 2px;';
                countEl.textContent = numberFormatter(count);
                dropEl.appendChild(countEl);

                dropsDiv.appendChild(dropEl);
            }

            entryEl.appendChild(dropsDiv);
        }

        return entryEl;
    }

    /**
     * Delete a single historical entry (matched by `lootEntryIdentity`, not `characterActionId`).
     *
     * Delegates to `lootLogHistory.deleteEntry`, which queues the delete on the
     * same chain as `mergeAndSave` — this used to read and save directly, which
     * raced a merge arriving from a `loot_log_updated` message in flight at the
     * same time and could have the merge's stale read put the just-deleted
     * entry straight back.
     * @param {Object} entry - The stored entry the row was drawn from
     */
    async deleteHistoricalEntry(entry) {
        await lootLogHistory.deleteEntry(entry);
    }

    /**
     * Get action category from HRID (e.g. "/actions/cooking/donut" → "Cooking")
     * @param {string} actionHrid
     * @returns {string|null}
     */
    getActionCategory(actionHrid) {
        if (!actionHrid) return null;
        const parts = actionHrid.split('/');
        // Format: /actions/category/name
        if (parts.length >= 3) {
            const category = parts[2];
            return category.charAt(0).toUpperCase() + category.slice(1);
        }
        return null;
    }

    /**
     * Create an SVG action icon element
     * @param {string} actionHrid - Action HRID
     * @param {number} size - Icon size in pixels
     * @returns {SVGElement|null}
     */
    createActionIcon(actionHrid, size) {
        const spriteUrl = this.getActionsSpriteUrl();
        if (!spriteUrl) return null;

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.style.flexShrink = '0';

        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        const iconName = actionHrid.split('/').pop();
        use.setAttribute('href', `${spriteUrl}#${iconName}`);
        svg.appendChild(use);

        return svg;
    }

    /**
     * Get the actions sprite URL (cached after first lookup)
     * @returns {string|null}
     */
    getActionsSpriteUrl() {
        if (!this.actionsSpriteUrl) {
            const el = document.querySelector('use[href*="actions_sprite"]');
            if (el) {
                const href = el.getAttribute('href');
                this.actionsSpriteUrl = href ? href.split('#')[0] : null;
            }
        }
        return this.actionsSpriteUrl;
    }

    /**
     * Get action display name from HRID
     * @param {string} actionHrid - Action HRID
     * @returns {string}
     */
    getActionName(actionHrid) {
        if (!actionHrid) return 'Unknown';
        const details = dataManager.getActionDetails(actionHrid);
        if (details?.name) return details.name;
        return actionHrid.split('/').pop().replace(/_/g, ' ');
    }

    /**
     * Cleanup when disabling feature
     */
    cleanup() {
        // Remove all injected spans
        const valueSpans = document.querySelectorAll('.mwi-loot-log-value');
        valueSpans.forEach((span) => span.remove());

        const avgTimeSpans = document.querySelectorAll('.mwi-loot-log-avgtime');
        avgTimeSpans.forEach((span) => span.remove());

        document.querySelectorAll('.mwi-loot-log-rates').forEach((el) => el.remove());

        // Remove historical entries section, and void any render still reading storage
        this.historyRenderGen += 1;
        const historySection = document.querySelectorAll('.mwi-loot-log-history');
        historySection.forEach((el) => el.remove());

        // Remove the enhancing summaries and merge panel, and drop the selection
        document.querySelectorAll('.mwi-loot-log-enhancing, .mwi-enh-merge-panel').forEach((el) => el.remove());
        this.enhSummaries.clear();
        this.enhSelected.clear();

        // Unregister all handlers
        this.unregisterHandlers.forEach((fn) => fn());
        this.unregisterHandlers = [];
        this.unregisterStatsObserver?.();
        this.unregisterStatsObserver = null;
        this.unregisterHistoryObserver?.();
        this.unregisterHistoryObserver = null;

        // Clear timers
        this.timerRegistry.clearAll();

        // Reset state
        this.currentLootLogData = null;
        this.itemsSpriteUrl = null;
        this.actionsSpriteUrl = null;
        this.historicalRendered = 0;
        this.luckCache.clear();
        this._missingPrices.clear();
        this._fightGen += 1;
        this._fights = null;
        this._fightMatch = null;
        this._historyEntries = null;
        this.initialized = false;
    }
}

// Exported for unit testing pure/standalone methods (e.g. calculateExpectedRunValue)
// without going through the feature registry's initialize() lifecycle.
export { LootLogStats };

// Export as feature module
export default {
    name: 'Loot Log Statistics',
    initialize: async () => {
        const lootLogStats = new LootLogStats();
        await lootLogStats.initialize();
        return lootLogStats;
    },
    cleanup: (instance) => {
        if (instance) {
            instance.cleanup();
        }
    },
};
