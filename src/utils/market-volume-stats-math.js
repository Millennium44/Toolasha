/**
 * Market Volume Stats — pure math
 *
 * Ported from the "交易量显示" (Trade Volume Display) userscript by baozhi &
 * SukiSukiDaiSuki (https://greasyfork.org/en/scripts/570243, CC-BY-NC-SA-4.0),
 * translated and adapted for Toolasha. Its `processMarketData`,
 * `calculateMedianPrice` and `getPriceTier` functions are the source for the
 * bucketing, weighted average/median, price-tier snapping and buy/sell split
 * below.
 *
 * A "row" is one sighting from the pooled history server: `{a, b, p, v, time}`
 * — best ask, best bid, an average transacted price, volume traded, and a
 * unix-seconds timestamp (see `market-history-api.js`). Pure: rows in,
 * numbers out. No DOM, no fetching.
 *
 * ## Deviation from the source: Average excludes unpriced rows
 *
 * The source's average divides `Σ(p·v)` by `Σv` over *every* row, including
 * rows whose price is non-positive (unknown) — a gap in the pool silently
 * drags the average toward zero because that row's volume still counts in the
 * denominator while contributing nothing to the numerator. Its own median
 * already excludes `p <= 0` rows. The average here is made consistent with
 * the median instead of reproducing the inconsistency: both exclude
 * non-positive prices from their input. Volume stays `Σv` over every row
 * regardless of price, since a trade's size is known even when its price
 * sighting is not.
 */

import { priceIncrement } from './market-values.js';

/** Whether a row carries a volume reading at all (null, '' and missing are "no reading", not 0) */
function hasVolumeReading(row) {
    return row?.v !== null && row?.v !== undefined && row?.v !== '' && Number.isFinite(Number(row.v));
}

/**
 * Rows whose `time` falls within the last `days` days of `now`.
 * @param {Array<{time: number}>} rows - Rows, unix-seconds `time`
 * @param {number} days - Window size in days
 * @param {number} [now] - Reference time in ms, defaults to `Date.now()`
 * @returns {Array<Object>} The rows within the window
 */
export function filterWindow(rows, days, now = Date.now()) {
    if (!Array.isArray(rows)) return [];
    const cutoffMs = now - days * 24 * 60 * 60 * 1000;
    return rows.filter((row) => typeof row?.time === 'number' && row.time * 1000 >= cutoffMs);
}

/**
 * Snap a price to the marketplace's price-tier ladder (the game's
 * `getBinnedPrice`), reusing `priceIncrement` from `market-values.js` rather
 * than reimplementing the digit-count step rule the source's `getPriceTier`
 * computed separately.
 * @param {number} price - Any price
 * @param {'up'|'down'} direction - Which way to snap
 * @param {number} [enhancementLevel=0] - Enhancement level; enhanced items step wider under the
 *   September 2026 market patch
 * @returns {number} The snapped price, or 0 for a non-positive input
 */
export function snapPriceTier(price, direction, enhancementLevel = 0) {
    const numeric = Number(price);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;

    // An average or a midpoint can be a fraction: rounded the way it snaps, so "up" never lands below the price
    const whole = direction === 'up' ? Math.ceil(numeric) : Math.trunc(numeric);
    if (whole <= 1) return 2;

    const step = priceIncrement(whole, enhancementLevel);
    const lower = whole - (whole % step);
    return direction === 'up' && whole > lower ? lower + step : lower;
}

/**
 * Volume-weighted median transacted price: sort priced rows, then find the
 * price at which half the traded volume has accumulated.
 * @param {Array<{p: number, v: number}>} rows - Rows in any order
 * @returns {number} The weighted median price, or 0 with no priced rows
 * @param {(row: Object) => number} [weightFn] - What to weigh each row by;
 *   defaults to its traded volume `v`. A source with no volume at all (mooket
 *   I) has nothing positive here to weigh by, which is why `computeMarketStats`
 *   passes a uniform weight of 1 per row instead when that happens — see there.
 */
export function weightedMedianPrice(rows, weightFn = (row) => row.v) {
    const priced = (rows || [])
        .filter((row) => row?.p > 0 && weightFn(row) > 0)
        .slice()
        .sort((a, b) => a.p - b.p);
    if (!priced.length) return 0;

    const totalWeight = priced.reduce((sum, row) => sum + weightFn(row), 0);
    if (totalWeight <= 0) return 0;

    const half = totalWeight / 2;
    let cumulative = 0;
    for (const row of priced) {
        cumulative += weightFn(row);
        if (cumulative >= half) return row.p;
    }
    return priced[priced.length - 1].p;
}

/**
 * Mean of the positive values in a row set's ask (`a`) or bid (`b') field.
 * @param {Array<Object>} rows - Rows
 * @param {'a'|'b'} field - Which field to average
 * @returns {number} The mean, or 0 with nothing positive to average
 */
function meanOfPositive(rows, field) {
    const values = rows.map((row) => row[field]).filter((value) => value > 0);
    if (!values.length) return 0;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Estimate how much of a window's traded volume was buyer-initiated
 * ("bought", lifting the ask) versus seller-initiated ("sold", hitting the
 * bid), from the source's hourly heuristic (`processMarketData`, L2288-2370).
 *
 * The pooled data records only that a trade happened and its average price —
 * not which side crossed the spread — so this is an estimate, not a
 * measurement: it is surfaced with that caveat in the panel's tooltip.
 *
 * Method: group rows by hour (`floor(time / 3600)`). For each hour, take the
 * mean ask and mean bid of that hour's positive `a`/`b` values, and of the
 * previous hour (either falling back to the other's average when it has
 * none). A row's volume then goes:
 * - entirely to "bought" when its price is at or above either hour's mean ask
 * - entirely to "sold" when its price is at or above neither ask but at or
 *   below either hour's mean bid
 * - split linearly across the two hours' combined ask/bid spread otherwise,
 *   or 50/50 when that spread is not positive or a side has no quote in either hour
 *
 * @param {Array<Object>} rows - Rows with `a`, `b`, `p`, `v`, `time`
 * @returns {{buyVolume: number, sellVolume: number}} Rounded to whole units
 */
export function splitBuySellVolume(rows) {
    if (!rows?.length) return { buyVolume: 0, sellVolume: 0 };

    const byHour = new Map();
    for (const row of rows) {
        if (typeof row?.time !== 'number') continue;
        const hour = Math.floor(row.time / 3600);
        if (!byHour.has(hour)) byHour.set(hour, []);
        byHour.get(hour).push(row);
    }
    const hours = [...byHour.keys()].sort((a, b) => a - b);

    let buyVolume = 0;
    let sellVolume = 0;

    for (let i = 0; i < hours.length; i += 1) {
        const hourRows = byHour.get(hours[i]);
        let curAsk = meanOfPositive(hourRows, 'a');
        let curBid = meanOfPositive(hourRows, 'b');

        let lastAsk = curAsk;
        let lastBid = curBid;
        // The hour before on the clock: across a gap in the history the last reading can be days old, and its
        // quotes say nothing about which side these trades were on
        const prevRows = byHour.get(hours[i] - 1);
        if (prevRows) {
            const prevAsk = meanOfPositive(prevRows, 'a');
            const prevBid = meanOfPositive(prevRows, 'b');
            lastAsk = prevAsk > 0 ? prevAsk : curAsk;
            lastBid = prevBid > 0 ? prevBid : curBid;
            // A side with no quote this hour takes the hour before's, never a bid or an ask of 0
            curAsk = curAsk > 0 ? curAsk : lastAsk;
            curBid = curBid > 0 ? curBid : lastBid;
        }

        for (const row of hourRows) {
            const v = Number(row.v) || 0;
            if (v <= 0) continue;
            const p = row.p;

            // A row with no price (the volume-only rows a merged feed adds for an hour mooket I has no row
            // in carry p = -1) says nothing about which side crossed: -1 sat below every bid and sent the whole
            // hour's volume to "sold". Halved, like the case with no spread to place it in
            if (!(p > 0)) {
                buyVolume += v * 0.5;
                sellVolume += v * 0.5;
                continue;
            }

            if ((curAsk > 0 && p >= curAsk) || (lastAsk > 0 && p >= lastAsk)) {
                buyVolume += v;
                continue;
            }
            if ((curBid > 0 && p <= curBid) || (lastBid > 0 && p <= lastBid)) {
                sellVolume += v;
                continue;
            }

            // A side nobody quoted in either hour is unknown, not 0: there is no spread to place the price in
            const bothSides = curAsk > 0 && curBid > 0 && lastAsk > 0 && lastBid > 0;
            const avgRange = bothSides ? (curAsk - curBid + (lastAsk - lastBid)) / 2 : 0;
            if (avgRange > 0) {
                const minBid = Math.min(curBid, lastBid);
                const maxAsk = Math.max(curAsk, lastAsk);
                const actualRange = maxAsk - minBid;
                if (actualRange > 0) {
                    const buyRatio = (p - minBid) / actualRange;
                    buyVolume += v * buyRatio;
                    sellVolume += v * (1 - buyRatio);
                    continue;
                }
            }
            buyVolume += v * 0.5;
            sellVolume += v * 0.5;
        }
    }

    return { buyVolume: Math.round(buyVolume), sellVolume: Math.round(sellVolume) };
}

/**
 * @typedef {Object} MarketWindowStats
 * @property {boolean} hasData - Whether any price or volume row fell in this window
 * @property {boolean} hasTrades - Whether any of those rows carry a real trade price
 * @property {number|null} volume - Total traded volume (Σv over every row); null only for merged volume
 *   with no reading in the window
 * @property {number} avgPrice - Volume-weighted average of priced rows, or the
 *   ask/bid midpoint when `hasTrades` is false and both sides are quoted
 * @property {number} medianPrice - Volume-weighted median of priced rows, or the
 *   same ask/bid midpoint as `avgPrice` when `hasTrades` is false
 * @property {number} buyVolume - Estimated buyer-initiated volume
 * @property {number} sellVolume - Estimated seller-initiated volume
 * @property {number} minPrice - Lowest traded price, snapped down a tier, or
 *   `NaN` when `hasTrades` is false (there is no trade price to derive it from)
 * @property {number} maxPrice - Highest traded price, snapped up a tier, or
 *   `NaN` when `hasTrades` is false
 */

/**
 * All five stats for one already-windowed set of rows.
 *
 * A row set can have ask/bid quotes with no trades in them at all — an
 * enhanced item nobody happened to buy or sell in the window, which the pool
 * still reports on (`a`/`b` present, `p` and `v` both 0 on every row; see the
 * live probe this shipped from). `avgPrice`/`medianPrice` fall back to the
 * mean ask/bid midpoint in that case so the panel still has a price to show;
 * `minPrice`/`maxPrice` do not, since the module has never defined a
 * traded-range figure in terms of ask/bid and manufacturing one here would be
 * a new, unverified claim rather than a fallback.
 * @param {Array<Object>} rows - Rows already filtered to the window (see `filterWindow`)
 * @param {number} [enhancementLevel=0] - Enhancement level, for snapping min/max to its price tiers
 * @param {Object} [options]
 * @param {boolean} [options.volumeMerged] - Whether prices and volume come from different feeds
 * @param {Array<Object>} [options.volumeRows] - Separately windowed volume readings for a merged feed
 * @returns {MarketWindowStats}
 */
export function computeMarketStats(rows, enhancementLevel = 0, { volumeMerged = false, volumeRows = null } = {}) {
    const safeRows = Array.isArray(rows) ? rows : [];
    const readings = volumeMerged ? (volumeRows ?? safeRows).filter(hasVolumeReading) : safeRows;
    // A merged window can contain volume even if none of the price observations fell within it.
    const hasData = safeRows.length > 0 || readings.length > 0;
    const volume =
        volumeMerged && readings.length === 0
            ? null
            : readings.reduce((sum, row) => sum + Math.max(0, Number(row.v) || 0), 0);

    // See the module doc comment: unlike the source, both the average and the
    // median exclude non-positive prices from numerator and denominator alike.
    //
    // A source with no volume at all (mooket I; `v` is always 0 — see
    // `normaliseMooket1Rows`) has nothing positive to weigh by, which would
    // zero out both average and median rather than falling back to the ask/bid
    // midpoint `p` carries regardless. Weighing every priced row equally (1)
    // in that case is what lets a volume-less source still show a price; a
    // source that legitimately has *some* unvolumed hours mixed with volumed
    // ones (an ordinary gap in mooket II's data) keeps real volume-weighting,
    // since `anyVolume` is true and those hours simply weigh 0.
    const pricedRows = safeRows.filter((row) => row.p > 0);
    const hasTrades = pricedRows.length > 0;
    // Merged volume sits on one row per hour, so weighting prices by it would drop the rest of mooket I's
    // rows: prices stay uniform, as for plain mooket I.
    const anyVolume = !volumeMerged && pricedRows.some((row) => row.v > 0);
    const weightFn = (row) => (anyVolume ? Math.max(0, Number(row.v) || 0) : 1);

    const totalWeight = pricedRows.reduce((sum, row) => sum + weightFn(row), 0);
    let avgPrice = totalWeight > 0 ? pricedRows.reduce((sum, row) => sum + row.p * weightFn(row), 0) / totalWeight : 0;

    let medianPrice = weightedMedianPrice(safeRows, weightFn);

    let minPrice = 0;
    let maxPrice = 0;
    if (hasTrades) {
        const positivePrices = pricedRows.map((row) => row.p);
        minPrice = snapPriceTier(Math.min(...positivePrices), 'down', enhancementLevel);
        maxPrice = snapPriceTier(Math.max(...positivePrices), 'up', enhancementLevel);
    } else if (hasData) {
        // Sightings fell in the window but none of them was a trade, though the
        // order book itself is still sighted (an enhanced item's ask/bid is
        // polled regardless of whether anyone traded at it) — a plain ask/bid
        // mean, not a proper median, is "the available price basis" left once
        // there is nothing traded to weigh or sort. A window with no rows at
        // all (`hasData` false) has no ask/bid to fall back to either, and
        // keeps the plain 0s above — the panel never renders it regardless
        // (see market-volume-stats.js's `hasAnyData` gate).
        const meanAsk = meanOfPositive(safeRows, 'a');
        const meanBid = meanOfPositive(safeRows, 'b');
        const mid = meanAsk > 0 && meanBid > 0 ? (meanAsk + meanBid) / 2 : NaN;
        avgPrice = mid;
        medianPrice = mid;
        minPrice = NaN;
        maxPrice = NaN;
    }

    const { buyVolume, sellVolume } = splitBuySellVolume(safeRows);

    return { hasData, hasTrades, volume, avgPrice, medianPrice, buyVolume, sellVolume, minPrice, maxPrice };
}

/** The windows the panel shows, in days */
export const STAT_WINDOWS_DAYS = [1, 3, 5];

/**
 * `computeMarketStats` for each of the panel's three windows (1d/3d/5d), all
 * sliced from one fetch.
 * @param {Array<Object>} rows - Unfiltered rows for the widest window fetched
 * @param {number} [now] - Reference time in ms, defaults to `Date.now()`
 * @param {number} [enhancementLevel=0] - Enhancement level of the item the rows are for
 * @param {{volumeMerged?: boolean}} [options] - Whether prices and volume come from different feeds
 * @returns {{days: number, stats: MarketWindowStats}[]}
 */
export function computeAllWindows(rows, now = Date.now(), enhancementLevel = 0, { volumeMerged = false } = {}) {
    // Hourly chart totals sit on price rows. Use the volume feed's timestamps for rolling windows.
    const readings = volumeMerged && Array.isArray(rows) ? rows.flatMap((row) => row?.volumeReadings ?? [row]) : [];
    return STAT_WINDOWS_DAYS.map((days) => ({
        days,
        stats: computeMarketStats(filterWindow(rows, days, now), enhancementLevel, {
            volumeMerged,
            volumeRows: volumeMerged ? filterWindow(readings, days, now) : undefined,
        }),
    }));
}

/**
 * Trim the trailing zeros a fixed-decimal K/M/B string carries (`"558.10K"` ->
 * `"558.1K"`, `"558.00K"` -> `"558K"`), matching the source's
 * `formatCompactNumber`, which always trims rather than padding.
 * @param {string} text - A formatted magnitude string, e.g. from `formatKMB`
 * @returns {string}
 */
export function trimTrailingZeros(text) {
    if (typeof text !== 'string') return text;
    return text.replace(/(\.\d*?)0+(?=[A-Za-z]|$)/, '$1').replace(/\.(?=[A-Za-z]|$)/, '');
}
