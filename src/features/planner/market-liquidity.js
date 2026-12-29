/**
 * How fast a market will actually absorb what a method produces.
 *
 * ## The hole this closes
 *
 * A gold rate is a claim about *realizing* gold, and every step between the
 * action and the coins was modelled except the last one: somebody has to buy
 * what you made. The planner would rank a method at 134.3B/hr because its
 * outputs are priced at 134.3B/hr of ask, on a book where one unit changes hands
 * a week. You cannot sell into a market that is not there. The price is real and
 * the rate is fiction.
 *
 * The `sustainable` cap already says "a rate is only a rate while its inputs
 * last". This is the same sentence about the other end: *a rate is only a rate
 * while somebody is buying.*
 *
 * ## Where the number comes from
 *
 * The pooled market history Toolasha already fetches for the history chart. Each
 * row carries a traded volume, and `buildHistorySeries` already turns rows into
 * per-day volume with the ask/bid split the chart's tooltip shows. Summing that
 * over a window and dividing gives units per day, client-side, with no
 * order-book round trips — the same data the user is looking at when they say
 * "this thing sells once a week".
 *
 * Total volume rather than only the sell-into-bid half: a player selling can
 * either hit the bid or post an ask and wait to be lifted, and both are units of
 * that item changing hands. Counting only one side would halve every answer for
 * no reason.
 *
 * ## The two judgement calls, and why
 *
 * **You are not the only seller.** {@link liquidityShare} is the fraction of
 * observed trade this character is assumed to be able to capture: the player's
 * {@link LIQUIDITY_SHARE_SETTING}, a quarter unless changed. A quarter is already
 * aggressive — it says one in every four units traded market-wide is yours. It is
 * deliberately one number for every profit/hr rather than something clever about
 * spreads: the point is a sanity bound, and a bound nobody can explain is worse
 * than a blunt one.
 *
 * **A week is the horizon.** {@link LIQUIDITY_HORIZON_DAYS} is how far ahead a
 * total is allowed to count. A windfall you can only unwind over eight months
 * is not money the next step of a plan can spend, so what a method is worth is
 * what it can be turned into inside a week at the pace the book will take.
 *
 * ## Absence of data is not data showing absence
 *
 * Two different unknowns, and conflating them would either break the planner or
 * lie to it:
 *
 * - **The history is not available** — the pooled-history setting is off, or the
 *   server did not answer. Nothing is known about any item, so nothing is
 *   bounded and the panel says out loud that it is not checking. Crushing every
 *   rate to zero because a third-party server is down would be conservative in
 *   the same way that unplugging the computer is.
 * - **The history is available and shows no trades** — that *is* an answer, and
 *   it is the answer the user is complaining about. It bounds normally, all the
 *   way to zero if the pool watched the item for a month and saw nothing.
 */

import config from '../../core/config.js';
import { marketHistoryAPI as liveMarketHistoryAPI } from '../../utils/bundle-bridge.js';
import {
    buildHistorySeries,
    hasVolumeReading,
    sourceId as sourceIdOf,
    usualTradedPrice,
} from '../market/mooket/market-history-data.js';
import { runPool } from '../../utils/async-pool.js';

/**
 * Stands in while the market bundle has not published its history API: a source with no volume,
 * which this module reads as "nothing is known" rather than a measured zero.
 */
const NO_HISTORY = {
    enabled: false,
    currentSource: () => ({ key: 'none', hasVolume: false }),
    fetchHistory: async () => null,
};

/**
 * The market history API that holds the fetch cache and the source setting. Read through the bridge at
 * call time: this module is also carried inline by the utils bundle (the liquidity cap's fallback), and
 * importing the API directly would carry a second, never-initialized history cache with it.
 * @returns {Object} The live API, or a no-volume stand-in before the market bundle has loaded
 */
function marketHistoryAPI() {
    return liveMarketHistoryAPI() || NO_HISTORY;
}

/**
 * How long the history pool is still being waited out, for a caller that found volumes it could not measure and
 * wants to ask again once the pool answers.
 * @returns {number} Milliseconds left of the pool's cool-down; 0 when it is not cooling down (or not known)
 */
export function volumeCooldownMs() {
    try {
        return Number(marketHistoryAPI().cooldownRemainingMs?.()) || 0;
    } catch (error) {
        console.error('[MarketLiquidity] Reading the history cool-down failed:', error);
        return 0;
    }
}

/** How much history to average over. Long enough that a quiet week is not a verdict. */
export const LIQUIDITY_WINDOW_DAYS = 30;

/** The setting holding the share of an item's observed trade one character can take, in percent */
export const LIQUIDITY_SHARE_SETTING = 'profitCalc_liquidityShare';

/** That share when the setting is missing or unusable, in percent */
const DEFAULT_SHARE_PERCENT = 25;

/**
 * The share of an item's observed trade one character is assumed to be able to take.
 * Read from the setting on every call: every bundle carrying this module must answer alike.
 * @returns {number} A fraction from 0.01 to 1; a quarter when the setting is missing or out of range
 */
export function liquidityShare() {
    const percent = Number(config.getSettingValue(LIQUIDITY_SHARE_SETTING, DEFAULT_SHARE_PERCENT));
    return (percent >= 1 && percent <= 100 ? percent : DEFAULT_SHARE_PERCENT) / 100;
}

/** How far ahead a total is allowed to count as realizable */
export const LIQUIDITY_HORIZON_DAYS = 7;

/** Coins are not sold on the marketplace, so they never bound anything */
const COIN_HRID = '/items/coin';

/**
 * One session's answers. The planner asks about the same handful of items on
 * every replan, and the fetch behind this is a network round trip.
 * @type {Map<string, Object>}
 */
const cache = new Map();

/**
 * In-flight lookups, keyed the same way as {@link cache}. The planner, the
 * alchemy sort and every other profit surface can all ask about the same item
 * in the same instant — a shared method's output, say — and each used to pay
 * its own round trip. Caching the *promise* here, before it settles, folds
 * concurrent askers onto the one request, the same trick `marketAPI.fetch()`
 * already plays for the market-data load (see `feature-registry.js`).
 * @type {Map<string, Promise<Object>>}
 */
const pending = new Map();

/** Forget everything measured, for tests and for a hard refresh */
export function resetLiquidityCache() {
    cache.clear();
    pending.clear();
}

/**
 * The measurement behind {@link dailyVolume}, split out so its promise can be
 * handed to `pending` before it resolves rather than after.
 *
 * @param {string} itemHrid - The item
 * @param {number} enhancementLevel - Which variant
 * @param {string} key - The cache key for both maps
 * @param {{key: string, hasVolume: boolean}} source - The history source current when the lookup
 *   started (the one `key` is filed under); `hasVolume` decides whether it can be measured at all
 * @returns {Promise<{itemHrid: string, unitsPerDay: number, days: number, known: boolean}>}
 */
async function measureDailyVolume(itemHrid, enhancementLevel, key, source) {
    const unknown = { itemHrid, unitsPerDay: 0, days: 0, known: false };

    // A source that carries no volume (mooket I) tells us nothing about how much
    // trades — which is a different thing from a source that watched and saw
    // nothing. Treating its silence as a measured zero would crush every rate to
    // nothing the moment someone switched sources, so it stays unknown.
    if (!source.hasVolume) {
        cache.set(key, unknown);
        return unknown;
    }

    let answer = unknown;
    try {
        const rows = await marketHistoryAPI().fetchHistory(itemHrid, enhancementLevel, LIQUIDITY_WINDOW_DAYS);
        // The history API restarts a paced lookup under whatever source is current when its turn
        // comes, so these rows may belong to another pool (or to history switched off) than the one
        // `key` was filed under. Reading them with this source's volume support and caching the
        // result under `key` is how a pool with no volume leaves a measured zero behind.
        // (Only the pool is compared: a lookup begun with history on is a true measurement of that pool.)
        if (sourceIdOf(marketHistoryAPI().currentSource()) !== sourceIdOf(source)) return unknown;
        // Rows with no volume reading (mooket I's merged volume could not be had) say nothing about
        // how much trades: unknown, not a measured zero
        if (Array.isArray(rows) && rows.some((row) => hasVolumeReading(row))) {
            const series = buildHistorySeries(rows, LIQUIDITY_WINDOW_DAYS);
            const traded = series.reduce((sum, point) => sum + (Number(point.volume) || 0), 0);

            // Divided by the span the data covers, not by the number of days it
            // has a point for. A thing traded on four days out of thirty traded
            // four times in a month, not four times in four days — counting only
            // the days something happened is how an item that sells once a week
            // comes out looking like an item that sells once a day.
            // Only points that carry a volume reading count toward the span: a stretch the volume source
            // had nothing for is not a stretch in which nothing traded.
            const read = series.filter((point) => Number.isFinite(point.volume));
            const first = read[0]?.time || 0;
            const last = read[read.length - 1]?.time || first;
            const span = Math.min(LIQUIDITY_WINDOW_DAYS, Math.max(1, (last - first) / 86_400 + 1));

            answer = { itemHrid, unitsPerDay: traded / span, days: span, known: true };
            // Read off the rows already in hand, never a request of its own. Mooket I's third line is a
            // midpoint of the quotes rather than a price anyone paid, so it says nothing of what is usual
            // A null price with a time says the item was read and trades too little to have a usual one
            if (source.key !== 'mooket1') {
                Object.assign(answer, { usualPrice: usualTradedPrice(rows), usualAt: Date.now() });
            }
        }
    } catch (error) {
        console.error(`[MarketLiquidity] Reading the history for ${itemHrid} failed:`, error);
    }

    // Only a measurement is kept. An empty answer from a source that does carry volume
    // usually means pooled history was off or the host was unreachable; caching it
    // would outlive turning history on. The history API's own cool-down keeps a retry
    // cheap.
    if (answer.known) cache.set(key, answer);
    return answer;
}

/**
 * What is already known about an item's volume, without asking for it.
 *
 * `dailyVolume` starts the network lookup synchronously on a cache miss, before
 * it ever returns — so "call it and ignore the promise" still costs a request.
 * A surface that wants to cap a figure only where the answer is free needs to
 * ask this instead. The all-zones table is that surface: sixty-six rows of
 * ranking, where a lookup per distinct drop item was enough to have the pooled
 * host refuse us outright (measured live, 2026-09-18).
 *
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel=0] - Which variant
 * @returns {{itemHrid: string, unitsPerDay: number, days: number, known: boolean}|null}
 *   The cached measurement, or `null` when nothing has looked this up yet —
 *   which is not the same as a measured zero, and must not be read as one.
 */
export function cachedDailyVolume(itemHrid, enhancementLevel = 0) {
    return cache.get(volumeKey(marketHistoryAPI().currentSource(), itemHrid, enhancementLevel)) || null;
}

/**
 * The cache/pending key for one item under one history source.
 *
 * Includes whether pooled history is switched on at all, not only which pool
 * (mooket I/II) is selected: a lookup started while the setting was on can
 * still be in flight when the player turns it off, and without this the
 * answer it settles with would be filed and read back as though it had been
 * measured with history off — the "nothing is known" case the module doc
 * describes never actually holding once one real measurement had landed.
 *
 * @param {{key: string}} source - `marketHistoryAPI().currentSource()`
 * @param {string} itemHrid - The item
 * @param {number} enhancementLevel - Which variant
 * @returns {string}
 */
function volumeKey(source, itemHrid, enhancementLevel) {
    return `${sourceIdOf(source)}:${marketHistoryAPI().enabled}:${itemHrid}:${enhancementLevel}`;
}

/**
 * How many units of an item change hands in a day.
 *
 * @param {string} itemHrid - The item
 * @param {number} [enhancementLevel=0] - Which variant
 * @returns {Promise<{itemHrid: string, unitsPerDay: number, days: number, known: boolean}>}
 *   `known` is false when nothing could be measured — no setting, no server, no
 *   rows — which is different from a measured zero and must not be treated as one.
 */
export async function dailyVolume(itemHrid, enhancementLevel = 0) {
    // The same item is a different measurement in each history pool. One pool
    // has no volume at all, so reusing the other pool's answer on a source
    // switch silently leaves a stale cap in the planner.
    const source = marketHistoryAPI().currentSource();
    const key = volumeKey(source, itemHrid, enhancementLevel);
    const cached = cache.get(key);
    if (cached) return cached;

    const inFlight = pending.get(key);
    if (inFlight) return inFlight;

    const lookup = measureDailyVolume(itemHrid, enhancementLevel, key, source);
    pending.set(key, lookup);
    try {
        return await lookup;
    } finally {
        pending.delete(key);
    }
}

/**
 * How many units an hour the market will take from you.
 * @param {{unitsPerDay: number, known: boolean}} volume - From {@link dailyVolume}
 * @returns {number} Units per hour, or `Infinity` when nothing is known
 */
export function absorbablePerHour(volume) {
    if (!volume?.known) return Number.POSITIVE_INFINITY;
    return (liquidityShare() * Math.max(0, volume.unitsPerDay)) / 24;
}

/**
 * A traded volume, said the way somebody looking at a history chart would say it.
 * @param {{unitsPerDay: number, known: boolean}} volume - From {@link dailyVolume}
 * @returns {string} e.g. "~1/week", "~340/day"
 */
export function describeVelocity(volume) {
    const perDay = Math.max(0, Number(volume?.unitsPerDay) || 0);
    if (perDay <= 0) return 'has not traded';

    // The largest unit the count still rounds to at least one in. The threshold
    // is 0.995 rather than 1 because the number arrives as a quotient — an item
    // that traded four times in twenty-eight days is one a week, and float
    // arithmetic makes it 0.9999999999999999 of one.
    const roundsToOne = 0.995;
    if (perDay >= roundsToOne) return `~${Math.round(perDay)}/day`;
    const perWeek = perDay * 7;
    if (perWeek >= roundsToOne) return `~${Math.round(perWeek)}/week`;
    return `~${Math.round(perDay * 30)}/month`;
}

/**
 * Kept low so a method with many sale outputs — an alchemy drop table, a full
 * gathering method with its rare finds — does not burst the third-party history
 * server. Matches `MOOKET_CONCURRENCY` in `market-undercut-alerts.js` and
 * `price-target-alerts.js`, which bound the same server for the same reason;
 * this is a network round trip, not the CPU sweep `xph-calculator.js` batches
 * at 24, so it stays well under that.
 */
const VOLUME_CONCURRENCY = 4;

/**
 * How much of a rate survives, given what share of each output the market takes.
 *
 * Where every output says what it earns (`revenuePerHour`), each is bounded on its own: the copies the
 * market does not take earn nothing and the other outputs keep their full rate. Earnings at pace `f`
 * are then `gold × f − Σ revenue × max(0, f − share)`, which is concave and bends only at the shares,
 * so the best pace is 1 or one of them. Slowing down wins where the unsold pile costs more than
 * the rest earns, and the answer is never below the slowest-output one.
 *
 * Where an output's earnings are not known, the slowest output sets the pace for the whole method.
 *
 * @param {number} goldPerHour - The unbounded rate
 * @param {Array<{sold: Object, volume: Object, share: number}>} shares - Every output with the share of it
 *   the market takes, in [0, 1]
 * @param {number} [maxPace=1] - The fastest the method can run at all, for a method something else holds back (what
 *   can be bought for it). Below 1, `throttle` is already cut by it and `binding` is null when no output costs more
 * @returns {{throttle: number, binding: Object|null, short: Array<Object>, pace: number}} `throttle` is what is
 *   left of the rate, `binding` the output that costs the most of it, `short` every output that costs any
 *   (worst first) and `pace` the pace that figure is earned at
 */
export function boundPace(goldPerHour, shares, maxPace = 1) {
    const entries = shares.map(({ sold, volume, share }) => ({ ...sold, volume, share }));
    const gold = Number(goldPerHour);
    const perOutput = gold > 0 && entries.every((entry) => Number.isFinite(entry.revenuePerHour));
    if (!perOutput) {
        let throttle = maxPace;
        let binding = null;
        for (const entry of entries) {
            if (entry.share < throttle) {
                throttle = entry.share;
                binding = entry;
            }
        }
        return { throttle, binding, short: binding ? [binding] : [], pace: throttle };
    }

    const unsold = (entry) => entry.revenuePerHour * (1 - entry.share);
    // An output the market takes at least as fast as it can be made here costs nothing
    const short = entries
        .filter((entry) => unsold(entry) > 0 && entry.share < maxPace)
        .sort((a, b) => unsold(b) - unsold(a));
    if (!short.length) return { throttle: maxPace, binding: null, short: [], pace: maxPace };
    const earnedAt = (pace) =>
        gold * pace - short.reduce((sum, entry) => sum + entry.revenuePerHour * Math.max(0, pace - entry.share), 0);
    let pace = maxPace;
    for (const { share } of short) if (share < maxPace && earnedAt(share) > earnedAt(pace)) pace = share;
    return {
        throttle: Math.max(0, Math.min(1, earnedAt(pace) / gold)),
        binding: short[0],
        short,
        pace,
        ...(maxPace < 1 ? { maxPace } : {}),
    };
}

/**
 * An output's name: the caller's, or the game's own capitalization of its hrid (an alchemy result carries no names).
 * @param {{name?: string|null, itemHrid: string}} sold
 * @returns {string}
 */
export function soldName(sold) {
    if (sold.name) return sold.name;
    const words = sold.itemHrid.split('/').pop().split('_');
    return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

/** @param {Object} volume @returns {string} "trades ~5/day", or that nothing did */
const tradedText = (volume) => (volume?.unitsPerDay > 0 ? `trades ${describeVelocity(volume)}` : 'has not traded');

/** Outputs named in full before the rest are counted */
const NAMED_OUTPUTS = 4;

/**
 * The sentence naming what the market does not take.
 * @param {{binding: Object, short: Array<Object>, pace: number}} bound - From {@link boundPace}
 * @returns {string}
 */
export function describeBound({ binding, short, pace, maxPace = 1 }) {
    if (!Number.isFinite(binding?.revenuePerHour)) {
        return `${soldName(binding)} ${tradedText(binding.volume)}, and you are not the only seller.`;
    }
    const listed = short.slice(0, NAMED_OUTPUTS).map((entry) => {
        const percent = entry.share * 100;
        const part = percent > 0 && percent < 1 ? 'under 1%' : `${Math.round(percent)}%`;
        return `${soldName(entry)} ${tradedText(entry.volume)} (room for ${part} of yours)`;
    });
    const more = short.length - listed.length;
    const names = `${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
    return pace < maxPace
        ? `${names}. The unsold copies would cost more than the rest earns, so this is the profit at a slower pace.`
        : `${names}. Only the copies that sell are counted; every other output keeps its full rate.`;
}

/**
 * What the market lets a method actually earn, as a share of its claim: {@link boundPace} over
 * the traded volume of everything it has to sell.
 *
 * The volumes are fetched concurrently (bounded by {@link VOLUME_CONCURRENCY})
 * rather than one at a time — a method with several outputs used to pay a
 * network round trip per item, serially. The reduce below still walks the
 * outputs in their original order, so a tie between two equally-slow outputs
 * still resolves to whichever came first, exactly as it did serially.
 *
 * @param {Array<{itemHrid: string, unitsPerHour: number, revenuePerHour?: number}>} sells - What one hour produces
 * @param {number} [goldPerHour] - The rate being bounded; without it the slowest output sets the pace
 * @param {number} [maxPace=1] - See {@link boundPace}
 * @returns {Promise<{throttle: number, binding: Object|null, short: Array<Object>, pace: number,
 *   unmeasured?: Array<Object>}>} A multiplier in [0, 1], the output that set it, and (only when there are any)
 *   the outputs whose volume could not be measured, which bound nothing
 */
export async function sellThrottle(sells, goldPerHour, maxPace = 1) {
    const wanted = (sells || [])
        .map((sold, index) => ({ sold, index }))
        .filter(({ sold }) => sold?.itemHrid && sold.itemHrid !== COIN_HRID && (Number(sold?.unitsPerHour) || 0) > 0);

    const volumes = new Array(wanted.length);
    await runPool(wanted, VOLUME_CONCURRENCY, async ({ sold, index }) => {
        try {
            volumes[index] = await dailyVolume(sold.itemHrid, sold.enhancementLevel || 0);
        } catch (error) {
            // dailyVolume already settles its own failures as "unknown"; this is
            // a second net so one bad item can never take the others down with it.
            console.error(`[MarketLiquidity] Measuring volume for ${sold.itemHrid} failed:`, error);
            volumes[index] = { itemHrid: sold.itemHrid, unitsPerDay: 0, days: 0, known: false };
        }
    });

    const shares = [];
    for (const { sold, index } of wanted) {
        const volume = volumes[index];
        const wantedRate = Number(sold.unitsPerHour) || 0;
        const allowed = absorbablePerHour(volume);
        shares.push({ sold, volume, share: Number.isFinite(allowed) ? Math.min(1, allowed / wantedRate) : 1 });
    }

    const bound = boundPace(goldPerHour, shares, maxPace);
    const unmeasured = shares.filter(({ volume }) => !volume?.known).map(({ sold }) => sold);
    return unmeasured.length ? { ...bound, unmeasured } : bound;
}

/**
 * Bound a rate by how fast what it makes can be sold.
 *
 * Two bounds from the one measurement, because a rate makes two claims:
 *
 * - **the pace** — `goldPerHour` is throttled to what the book will absorb;
 * - **the total** — a rate that already carries a `sustainable` ceiling has that
 *   ceiling cut to what the throttled pace can realize inside
 *   {@link LIQUIDITY_HORIZON_DAYS}. An uncapped method is left uncapped: giving
 *   gathering a ceiling it never had would be a different bug.
 *
 * The rate is copied rather than edited. The ranking is rebuilt on every
 * refresh out of arrays other features hold, and quietly rewriting one of their
 * objects is how two surfaces start disagreeing about the same number.
 *
 * @param {Object} rate - A gold rate, carrying `sells: [{itemHrid, unitsPerHour}]`
 * @returns {Promise<Object>} The rate, bounded, with a `limits` note if it was
 */
export async function applySellLimit(rate) {
    const sells = Array.isArray(rate?.sells) ? rate.sells : [];
    if (!sells.length) return rate;

    const bound = await sellThrottle(sells, rate.goldPerHour);
    const { throttle, binding } = bound;
    if (!(throttle < 1) || !binding) return rate;

    const goldPerHour = Math.max(0, Number(rate.goldPerHour) || 0) * throttle;
    const limited = {
        ...rate,
        goldPerHour,
        limits: [
            ...(rate.limits || []),
            {
                kind: 'volume',
                note: `limited by market volume (${describeVelocity(binding.volume)})`,
                detail: describeBound(bound),
                throttle,
                itemHrid: binding.itemHrid,
            },
        ],
    };

    // Only a method that already had a ceiling gets a smaller one. An absent
    // ceiling (null/undefined) is unbounded and stays that way — Number(null)
    // is 0, and clamping to min(0, …) would zero a cap the rate never had.
    const rawCeiling = rate.sustainable?.gold;
    const ceiling = Number(rawCeiling);
    if (rate.sustainable && !rate.sustainable.unbounded && rawCeiling != null && Number.isFinite(ceiling)) {
        // At pace `p` the stock lasts 1/p as long, but each unit of it earns `throttle / p` of its claim: unsold
        // copies are lost for good, so neither the stock nor one unit is worth what it was
        const yieldShare = bound.pace > 0 ? Math.min(1, throttle / bound.pace) : 1;
        const realizable = Math.min(ceiling * yieldShare, goldPerHour * LIQUIDITY_HORIZON_DAYS * 24);
        const goldPerUnit = (Number(rate.sustainable.goldPerUnit) || 0) * yieldShare;
        limited.sustainable = {
            ...rate.sustainable,
            ...(goldPerUnit > 0 ? { goldPerUnit } : {}),
            gold: realizable,
            ...(goldPerUnit > 0 ? { units: realizable / goldPerUnit } : {}),
        };
    }

    return limited;
}

/** Below this, restocking an input is not something you do on demand */
const THIN_INPUT_PER_DAY = 1;

/**
 * Say when a method's *input* is the thing that barely trades.
 *
 * A note rather than a cap, deliberately. What an input costs is already inside
 * the margin, and a method run on stock you already hold is bounded by that
 * stock rather than by the book — the `sustainable` ceiling covers it. What the
 * book does decide is whether you could ever do this *again*, and a plan that
 * quietly assumes you can restock a once-a-week item is worth one line of doubt.
 *
 * @param {Object} rate - A gold rate, whose `itemHrid` is what it consumes
 * @returns {Promise<Object>} The rate, with a note if its input is thin
 */
export async function applyInputNote(rate) {
    if (!rate?.itemHrid) return rate;

    const volume = await dailyVolume(rate.itemHrid);
    if (!volume.known || volume.unitsPerDay >= THIN_INPUT_PER_DAY) return rate;

    const name = rate.sustainable?.unitLabel || rate.itemName || rate.itemHrid.split('/').pop();
    return {
        ...rate,
        limits: [
            ...(rate.limits || []),
            {
                kind: 'input',
                note:
                    volume.unitsPerDay > 0
                        ? `restocking ${name} means buying into a ${describeVelocity(volume)} book`
                        : `restocking ${name} means buying an item that has not traded`,
                itemHrid: rate.itemHrid,
            },
        ],
    };
}

/**
 * Warm the shared volume cache for every item a batch of rates could ask
 * about, before bounding them one at a time.
 *
 * `applySellLimit` and `applyInputNote` already ask {@link dailyVolume} for
 * exactly these items, in the loop below — this changes nothing about what
 * gets asked, only when. Without it, a ranking of a few hundred rates paid the
 * {@link VOLUME_CONCURRENCY} bound per *rate* rather than once for the whole
 * sweep: a rate with a single output used one of four allowed slots and the
 * other three sat idle until that rate's own `await` returned, because the
 * next rate did not get a turn until this one finished completely. Fetching
 * the union of every rate's items up front lets all of them compete for the
 * same four slots continuously instead of a handful at a time between rates.
 *
 * A rate whose own fields throw when read (the loop below already has to
 * survive that) is skipped here rather than allowed to abort the prefetch —
 * the existing per-rate handling still runs into the same throw afterwards
 * and is where it is actually reported.
 *
 * @param {Array<Object>} rates - Gold rates, read for `sells` and `itemHrid`
 * @param {((progress: {done: number, total: number}|null) => void)|undefined} [onProgress] - Told
 *   `{done, total}` as each uncached lookup settles, and `null` once the sweep ends. Never called for a
 *   sweep with nothing uncached. A throw from it is logged and ignored.
 * @returns {Promise<void>}
 */
async function prefetchVolumes(rates, onProgress) {
    const wanted = new Map();
    for (const rate of rates) {
        try {
            for (const sold of rate?.sells || []) {
                if (!sold?.itemHrid || sold.itemHrid === COIN_HRID) continue;
                const enhancementLevel = sold.enhancementLevel || 0;
                wanted.set(`${sold.itemHrid}:${enhancementLevel}`, { itemHrid: sold.itemHrid, enhancementLevel });
            }
            if (rate?.itemHrid) {
                wanted.set(`${rate.itemHrid}:0`, { itemHrid: rate.itemHrid, enhancementLevel: 0 });
            }
        } catch (error) {
            console.error('[MarketLiquidity] Reading a rate to prefetch its volumes failed:', error);
        }
    }

    // Only what is not already measured is work. A measurement that is cached answers at once, so
    // counting it would show a count for a sweep that has nothing to wait for.
    const todo = [...wanted.values()].filter(
        ({ itemHrid, enhancementLevel }) => !cachedDailyVolume(itemHrid, enhancementLevel)
    );
    const total = todo.length;
    let done = 0;
    const report = (progress) => {
        if (typeof onProgress !== 'function') return;
        try {
            onProgress(progress);
        } catch (error) {
            console.error('[MarketLiquidity] A progress callback failed:', error);
        }
    };

    try {
        await runPool(todo, VOLUME_CONCURRENCY, async ({ itemHrid, enhancementLevel }) => {
            try {
                await dailyVolume(itemHrid, enhancementLevel);
            } catch (error) {
                // dailyVolume already settles its own failures as "unknown"; this is
                // a second net, the same one sellThrottle keeps below.
                console.error(`[MarketLiquidity] Prefetching volume for ${itemHrid} failed:`, error);
            }
            // Counted when the lookup settles, whatever it settled with: a refused or cooling-down
            // pool settles the rest at once, so the count runs to its end instead of freezing
            done += 1;
            report({ done, total });
        });
    } finally {
        // The sweep is over, so whoever showed a count stops showing it
        if (total > 0) report(null);
    }
}

/**
 * Mark a rate whose sold outputs include one with no volume measurement.
 *
 * A rate cut by a measured output's `volume` limit is still marked when a co-product went unmeasured:
 * the measured limit says nothing about the other output's market. The rate is copied, never edited,
 * for the reason {@link applySellLimit} gives.
 *
 * @param {Object} rate - A bounded gold rate
 * @returns {Object} The rate, with an `unmeasured` limit when one of its outputs was not checked
 */
function markUnmeasured(rate) {
    try {
        return markUnmeasuredUnsafe(rate);
    } catch (error) {
        console.error('[MarketLiquidity] Checking a rate for unmeasured outputs failed:', error);
        return rate;
    }
}

/** @param {Object} rate - See {@link markUnmeasured} @returns {Object} The rate, marked or not */
function markUnmeasuredUnsafe(rate) {
    const sells = Array.isArray(rate?.sells) ? rate.sells : [];
    const unmeasured = sells.find(
        (sold) =>
            sold?.itemHrid &&
            sold.itemHrid !== COIN_HRID &&
            (Number(sold.unitsPerHour) || 0) > 0 &&
            !cachedDailyVolume(sold.itemHrid, sold.enhancementLevel || 0)?.known
    );
    if (!unmeasured) return rate;

    const name = unmeasured.name || unmeasured.itemHrid.split('/').pop().replace(/_/g, ' ');
    return {
        ...rate,
        limits: [
            ...(rate.limits || []),
            {
                kind: 'unmeasured',
                note: `market volume for ${name} not measured`,
                itemHrid: unmeasured.itemHrid,
            },
        ],
    };
}

/**
 * Which pool volumes come from now, and whether it may be asked. A bound made under one answer says nothing under
 * another.
 * @returns {string} Compared for equality only
 */
export function volumeSource() {
    return `${sourceIdOf(marketHistoryAPI().currentSource())}:${marketHistoryAPI().enabled}`;
}

/**
 * Whether the history source now selected has measured any item at all this session.
 * @returns {boolean} False when nothing was checked, which the panel has to be able to say
 */
export function anyVolumeMeasured() {
    const sourcePrefix = `${volumeSource()}:`;
    return [...cache.entries()].some(([key, entry]) => key.startsWith(sourcePrefix) && entry.known);
}

/**
 * Whether bounding a rate would have to look a volume up, or everything it asks about is measured already.
 * @param {Object} rate - A gold rate
 * @returns {boolean} True when at least one item it sells (or eats) has no cached measurement
 */
export function needsVolumeLookup(rate) {
    try {
        if (rate?.itemHrid && !cachedDailyVolume(rate.itemHrid)) return true;
        return (rate?.sells || []).some(
            (sold) =>
                sold?.itemHrid &&
                sold.itemHrid !== COIN_HRID &&
                !cachedDailyVolume(sold.itemHrid, sold.enhancementLevel || 0)
        );
    } catch {
        // A rate whose fields throw is reported by the bounding itself
        return true;
    }
}

/**
 * Bound some rates, each beside the version that says one of its outputs was not checked.
 *
 * `marked` is taken in the same pass as the bound, so the mark describes what that bound was made from. Which
 * of the two to show depends on whether anything was measured at all ({@link anyVolumeMeasured}): with nothing
 * measured the panel says so once, for every rate.
 *
 * @param {Array<Object>} rates - Gold rates
 * @param {Object} [options] - Options
 * @param {Function} [options.onProgress] - See {@link prefetchVolumes}. Per call, never shared, so
 *   overlapping sweeps each report to their own caller.
 * @returns {Promise<Array<{bounded: Object, marked: Object}>>} One entry per rate, in the order given
 */
export async function boundRates(rates, { onProgress } = {}) {
    const list = Array.isArray(rates) ? rates : [];

    await prefetchVolumes(list, onProgress);

    const results = [];
    for (const rate of list) {
        let bounded = rate;
        try {
            bounded = await applyInputNote(await applySellLimit(rate));
        } catch (error) {
            console.error('[MarketLiquidity] Bounding a rate failed:', error);
        }
        results.push({ bounded, marked: markUnmeasured(bounded) });
    }
    return results;
}

/**
 * Bound every rate in a ranking, and say whether the bounding could happen at all.
 *
 * @param {Array<Object>} rates - Gold rates
 * @param {Object} [options] - Options
 * @param {Function} [options.onProgress] - See {@link prefetchVolumes}
 * @returns {Promise<{rates: Array<Object>, measured: boolean}>} The rates, best
 *   first, and whether any volume figure was available — a run where none was is
 *   a run where nothing was checked, which the panel has to be able to say
 */
export async function applyLiquidityLimits(rates, { onProgress } = {}) {
    const results = await boundRates(rates, { onProgress });
    // Some volume figures landed and this rate's own output has none: it was left unbounded, which
    // is "not checked", not "checked and fine". The panel-wide note only fires when nothing at all
    // was measured, so without a mark here the rate reads exactly like one that passed the check.
    const measured = anyVolumeMeasured();
    const bounded = results.map((result) => (measured ? result.marked : result.bounded));
    bounded.sort((a, b) => (Number(b.goldPerHour) || 0) - (Number(a.goldPerHour) || 0));
    return { rates: bounded, measured };
}

export default {
    liquidityShare,
    LIQUIDITY_HORIZON_DAYS,
    LIQUIDITY_WINDOW_DAYS,
    dailyVolume,
    cachedDailyVolume,
    absorbablePerHour,
    describeVelocity,
    boundPace,
    soldName,
    describeBound,
    sellThrottle,
    applySellLimit,
    applyInputNote,
    boundRates,
    needsVolumeLookup,
    anyVolumeMeasured,
    volumeSource,
    applyLiquidityLimits,
    resetLiquidityCache,
    volumeCooldownMs,
};
