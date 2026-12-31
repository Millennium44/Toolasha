/**
 * Official market values and the tradable-range clamp.
 *
 * Since the 8/13/2026 update the game publishes an estimated value for every
 * item and enhancement level — the same figure behind the inventory's "Total
 * Market Value" tooltip. Two things follow from it:
 *
 *  - A **value** for items whose live order book is empty or stale, so networth
 *    can price an illiquid item the way the game does rather than falling all
 *    the way back to crafting cost.
 *  - A **tradable range** (about ±10% around the value): the game rejects buy
 *    or sell orders outside it, so a hypothetical sell above the band or buy
 *    below it cannot actually fill. A stale snapshot price parked outside the
 *    band would otherwise print an impossible profit or valuation.
 *
 * The range is computed the way the game computes it: ±10% of the value,
 * snapped outward to the price-increment ladder and widened by one bin on each
 * side. The ladder is the game client's own `binGap` tiering — finer bins than
 * before the September 2026 market patch, and a 5x step for enhanced items; see
 * {@link priceIncrement}. Every pushed order book also carries the game's own
 * band (`priceBandMins`/`priceBandMaxs` per level); while one is under an hour
 * old it is used as is, and the band is computed from the value only when none
 * is at hand. One caveat: bands *recalibrate toward* the value at ≤1% per
 * hourly pass, so right after a value moves, the game's actual band lags what
 * this computes from the new value until the passes catch up. An item new to the
 * market is the extreme of it: hours after the 2026-12-24 patch the live bands of
 * three new items reached about 1.8x either side of the value, and their real
 * trades sat far outside ±10%. So a computed band gives way to the market's own
 * trades — see {@link setTradedAverageSource}.
 *
 * The developer can also switch the ranges off for a whole server (live, 2026-12-27). Its order books then
 * carry no band keys at all, which is how this module knows: see {@link noteRangeState}. Net worth alone then
 * also reads an absurd ask as the usual price, whatever the player chose: see {@link holdAbsurdAsk}. While they are off
 * two questions that share one answer otherwise come apart:
 *
 *  - What will the game **accept**? Any price. {@link clampToBand} passes everything through.
 *  - What is a quote **believable** as, for valuing? The range also kept a lone listing at a hundred times the
 *    real price out of net worth and profit, so the market file's trades and the last value can do that job instead:
 *    see {@link holdToTrades}. That is the player's choice, off by default ({@link priceChecksOn}): off, the best
 *    offers are the prices (net worth's absurd asks aside), and nothing warns or refuses.
 *
 * The map is reached through the game's own `localStorageUtil.getMarketItemValues()`
 * (via dataManager), which decompresses the localStorage blob for us — reading it
 * raw yields compressed bytes. The dev's advice was to cache it rather than
 * re-fetch, so the util is called at most once per refresh interval and the map
 * is swapped only when its version changes; everything else reads the cache.
 * A pushed `market_item_values_updated` message swaps the cache directly —
 * see {@link applyMarketValuesMessage} — so a mid-session refresh does not wait
 * out the interval.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';

/** The width of the tradable range either side of the value (~±10%). */
export const BAND_FACTOR = 1.1;

/**
 * The width measured on live for items new to the market (2026-12-24: 1.79-1.81x either side of the value for
 * Ancient Lumber, Eternal Milk and Explorer's Compass). Used only where real trades rule the usual width out.
 */
export const WIDE_BAND_FACTOR = 1.8;

/** Re-read the value map at most this often; the game util decompresses on each call. */
const REFRESH_INTERVAL_MS = 30_000;

/**
 * How long an empty read stands before the map is asked for again. Short, so the first map is picked up
 * at once, but one pricing pass calls this tens of thousands of times before there is one.
 */
const EMPTY_RETRY_MS = 250;

let cache = { version: null, values: null };
let lastRefresh = 0;
/** When a read last found no map, or null */
let lastEmptyRead = null;

/**
 * Moves every time the value map is swapped (first load, a pushed message, a newer stored map).
 * The swap changes what getPrice() clamps and fills without any order book moving, so it never
 * reaches the market's change log; a cache over derived prices keys on this instead.
 */
let valuesEpoch = 0;

/**
 * A counter that moves whenever the official value map (and so every band and every empty-side fill
 * derived from it) is replaced, and whenever the game's price ranges go off or come back.
 * @returns {number}
 */
export function getMarketValuesEpoch() {
    return valuesEpoch;
}

/**
 * Bands already computed for the current value map: itemHrid → band per
 * enhancement level (array index), `null` where the item has no value.
 * Every getItemPrice call goes through reconcileBook/clampToBand, and the band
 * arithmetic allocates a couple of strings each time, so the result is kept per
 * (item, level) and thrown away with the map it was derived from.
 * @type {Map<string, Array<{min:number,max:number}|null>>}
 */
let bandCache = new Map();

/**
 * Re-read the value map through the game util, throttled and version-guarded so
 * the decompress happens at most once per interval and only swaps the cache when
 * the map actually changed. Cheap to call often.
 * @param {number} [now=Date.now()] - Injectable clock, for tests
 * @returns {Object|null} `{ itemHrid: { level: value } }`, or null before any read
 */
export function refreshMarketValues(now = Date.now()) {
    if (cache.values && now - lastRefresh < REFRESH_INTERVAL_MS) return cache.values;
    // A clock that stepped backwards does not hold the retry off
    if (!cache.values && lastEmptyRead !== null && now >= lastEmptyRead && now - lastEmptyRead < EMPTY_RETRY_MS) {
        return null;
    }
    if (typeof dataManager.getMarketItemValues !== 'function') return cache.values;
    lastRefresh = now;
    try {
        const payload = dataManager.getMarketItemValues();
        const version = payload?.marketValuesVersion ?? null;
        const values = payload?.marketItemValues ?? null;
        // A pushed map can be ahead of localStorage beyond the refresh window.
        // Once a version is known, only a newer stored version may replace it.
        const newerVersion = cache.version === null || (version !== null && version > cache.version);
        if (values && version !== cache.version && newerVersion) {
            cache = { version, values };
            bandCache = new Map();
            valuesEpoch += 1;
        }
        lastEmptyRead = cache.values ? null : now;
        return cache.values;
    } catch (error) {
        console.error('[Market Values] Reading market values failed:', error);
        lastEmptyRead = cache.values ? null : now;
        return cache.values;
    }
}

/**
 * Whether the game publishes a value map and this page has not been given one yet (a browser with no stored
 * copy, before the game's first push). Until it lands no price is held to its tradable range: a listing far
 * outside it is returned as quoted. False when the game offers no map at all, or one this build cannot read:
 * waiting would not bring one.
 *
 * The same while the ranges are off: the last map is then all that holds an item with no recent trades
 * ({@link holdToTrades}), so without one a lone listing is taken at face value.
 * @returns {boolean}
 */
export function marketValuesMissing() {
    if (refreshMarketValues()) return false;
    if (typeof localStorageUtil === 'undefined' || typeof localStorageUtil.getMarketItemValues !== 'function') {
        return false;
    }
    return !dataManager.getMarketItemValues();
}

/**
 * Per-call context for the price helpers below.
 *
 * @typedef {Object} BookOptions
 * @property {boolean} [foreign] - The price comes from another server's market (the test server's
 *   optional live-server prices). The value map and tradable bands this module holds are the page
 *   server's own, so applying them would clamp that price into the wrong range (a live 43K
 *   Moonstone read as the test server's 416K floor) and fill empty sides with the wrong server's
 *   values. Only snapshot consumers pass it; the page's own order books keep the page's rules.
 * @property {boolean} [askEstimated] - The ask was already held to the item's usual price ({@link holdToTrades})
 * @property {boolean} [bidEstimated] - The same for the bid
 */

/**
 * The official value of one item at one enhancement level, from cache.
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {BookOptions} [options] - `foreign` yields no value (the map is the page server's)
 * @returns {number|null}
 */
export function marketValueFor(itemHrid, enhancementLevel = 0, options = {}) {
    if (options?.foreign) return null;
    const value = cache.values?.[itemHrid]?.[String(enhancementLevel)];
    return typeof value === 'number' && value > 0 ? value : null;
}

/**
 * `BinGapUnitTiers` from the game client (September 2026 market patch): the step
 * unit for a 4+ digit price by its leading two digits, `[upperExclusive, unit]`.
 * Leading digits 90-99 fall through to 40.
 */
const BIN_GAP_UNIT_TIERS = [
    [12, 4],
    [15, 5],
    [18, 6],
    [24, 8],
    [30, 10],
    [36, 12],
    [48, 16],
    [60, 20],
    [75, 25],
    [90, 30],
];

/**
 * The game client's `binGap` under the September 2026 market patch.
 *
 * 1-2 digits: 1. 3 digits: by first digit — unenhanced 1-3 → 1, 4-7 → 2, 8-9 → 4;
 * enhanced 1 → 2, 2-3 → 5, 4-7 → 10, 8-9 → 20. 4+ digits: the tier unit for the
 * leading two digits × 10^(digits−4), and 5× that for an enhanced item.
 * @param {number} whole - A positive whole price
 * @param {number} enhancementLevel - Enhancement level; any level above 0 is "enhanced"
 * @returns {number}
 */
function binGap(whole, enhancementLevel) {
    const text = String(whole);
    const digits = text.length;
    if (digits <= 2) return 1;
    const enhanced = enhancementLevel > 0;
    if (digits === 3) {
        const first = Number(text[0]);
        if (enhanced) {
            if (first === 1) return 2;
            if (first <= 3) return 5;
            return first <= 7 ? 10 : 20;
        }
        if (first <= 3) return 1;
        return first <= 7 ? 2 : 4;
    }
    const lead2 = Number(text.slice(0, 2));
    const tier = BIN_GAP_UNIT_TIERS.find(([limit]) => lead2 < limit);
    const unit = (tier ? tier[1] : 40) * 10 ** (digits - 4);
    return enhanced ? 5 * unit : unit;
}

/** The lowest price an order can carry: the game's `getBinnedPrice` answers 2 for anything at or below 1. */
const MIN_ORDER_PRICE = 2;

/**
 * The marketplace's price increment at a price — the step of the game client's
 * `getBinnedPrice`, which is its `binGap`: 1,000-1,199 → 4, 1,200-1,499 → 5 …
 * 9,000-11,999 → 40, scaling ×10 per extra digit, and 5× for an enhanced item
 * (own table below 1,000). Every tier boundary is a multiple of the step just
 * below it, which {@link nextPriceUp} relies on.
 * @param {number} price - Any price (fractions are floored, as the game does)
 * @param {number} [enhancementLevel=0] - Enhancement level of the item being priced
 * @returns {number} The increment the ladder assigns that price
 */
export function priceIncrement(price, enhancementLevel = 0) {
    const whole = Math.floor(price);
    if (!(whole > 0)) return 1;
    return binGap(whole, enhancementLevel);
}

/**
 * The next price on the increment ladder strictly above `price`.
 *
 * The step is the one at `price` itself, and the result is snapped to a
 * multiple of it — every tier boundary is a multiple of the step below it, so
 * 999 goes to 1,000 rather than 1,001.
 * @param {number} price - A price (fractions are floored first)
 * @param {number} [enhancementLevel=0] - Enhancement level of the item being priced
 * @returns {number} The next ladder price up; 2, the lowest price an order can carry, for anything below 2
 */
export function nextPriceUp(price, enhancementLevel = 0) {
    const whole = Math.floor(price);
    if (!(whole > 0)) return MIN_ORDER_PRICE;
    const step = priceIncrement(whole, enhancementLevel);
    return (Math.floor(whole / step) + 1) * step;
}

/**
 * The next price on the increment ladder strictly below `price`.
 *
 * The step is taken from one below `price`, so crossing down into a finer
 * tier uses the finer step: 1,200 goes to 1,196 (the step at 1,199 is 4), not 1,195
 * (the step at 1,200 is 5). Never goes below 2, the lowest price an order can carry: the game's
 * `getBinnedPrice` turns anything at or below 1 into 2, so at 2 the answer is 2 itself.
 * @param {number} price - A price (fractions are rounded up first, so the result stays below it)
 * @param {number} [enhancementLevel=0] - Enhancement level of the item being priced
 * @returns {number} The next ladder price down, floored at 2
 */
export function nextPriceDown(price, enhancementLevel = 0) {
    const below = Math.ceil(price) - 1;
    if (!(below > MIN_ORDER_PRICE)) return MIN_ORDER_PRICE;
    const step = priceIncrement(below, enhancementLevel);
    return Math.max(MIN_ORDER_PRICE, Math.floor(below / step) * step);
}

/**
 * The tradable range implied by a market value, as the game computes it:
 * ±10%, snapped outward to the increment ladder, then one bin wider on each side.
 *
 * The outward snap sizes its step from the raw ±10% figure, as `getBinnedPrice`
 * sizes the step from its input, and keeps the float product (460 × 1.1 lands a
 * hair above 506 and snaps a step further out, which the game does too).
 *
 * The widening step is one bin from the snapped edge, sized by the gap of the
 * price it reaches: an enhanced min snapped to 300,000 widens to 295,000 by the
 * 5,000 gap below 300,000, not by the 6,000 gap at the raw figure. The min is
 * also floored at the item's vendor sell price. Both were measured against the
 * game's own `priceBandMins`/`priceBandMaxs` on the test server (2026-09-25).
 * @param {number|null} value - Market value
 * @param {number} [enhancementLevel=0] - Enhancement level the value is for
 * @param {number} [vendorPrice=0] - The item's shop sell price; floors the min
 * @param {number} [factor=BAND_FACTOR] - How far the band reaches either side of the value
 * @returns {{min:number, max:number}|null}
 */
export function bandFromValue(value, enhancementLevel = 0, vendorPrice = 0, factor = BAND_FACTOR) {
    if (!(value > 0)) return null;
    const rawMax = value * factor;
    const maxStep = priceIncrement(rawMax, enhancementLevel);
    const snappedMax = Math.ceil(rawMax / maxStep) * maxStep;
    const rawMin = value / factor;
    const minStep = priceIncrement(rawMin, enhancementLevel);
    const snappedMin = Math.floor(rawMin / minStep) * minStep;
    const below = snappedMin - 1;
    let min = below > 0 ? below - (below % priceIncrement(below, enhancementLevel)) : 0;
    if (vendorPrice > 0 && min < vendorPrice) min = vendorPrice;
    const max = Math.max(min, snappedMax + priceIncrement(snappedMax, enhancementLevel));
    return { min, max };
}

/**
 * The game's own bands from pushed order books: `${itemHrid}:${level}` → bounds
 * and arrival time. Preferred over a computed band while fresh.
 * @type {Map<string, {min:number, max:number, at:number}>}
 */
let wireBands = new Map();

/**
 * How long a pushed band is trusted: the game recalibrates bands hourly
 * (`recalibrationIntervalMinutes: 60`), so an older one may have moved.
 */
const WIRE_BAND_TTL_MS = 60 * 60_000;

/**
 * Whether this server's price ranges are switched off: null while nothing has said either way, which prices
 * exactly as `false` does.
 */
let rangesOff = null;
/** When a book last said so on this page, in ms, or null when what is known came from storage */
let rangesObservedAt = null;
/** Told of every book that says whether the ranges are on; see {@link setRangeStateListener} */
let rangeStateListener = null;

/**
 * Whether this server's price ranges are known to be switched off, so the game takes an order at any price.
 * False while that is unknown.
 * @returns {boolean}
 */
export function areTradableRangesOff() {
    return rangesOff === true;
}

/**
 * What the books of this page have said about the ranges, for a listener that joined late.
 * @returns {{off: boolean, at: number}|null} Null when no book has said anything yet
 */
export function observedRangeState() {
    return rangesObservedAt === null ? null : { off: rangesOff === true, at: rangesObservedAt };
}

/**
 * Follow the ranges going off and coming back. Set by the market API, which keeps the last state in storage and
 * reprices everything on a change.
 * @param {((state: {off: boolean, at: number, changed: boolean, observed: boolean}) => void)|null} listener -
 *   Called for every book that answers the question (`observed`), and for a stored state taken over. `changed`
 *   when prices already worked out no longer stand
 */
export function setRangeStateListener(listener) {
    rangeStateListener = typeof listener === 'function' ? listener : null;
}

/**
 * Take in a state of the ranges, from a book or from storage.
 * @param {boolean} off - Whether they are off
 * @param {number} at - When that was so
 * @param {boolean} observed - Read off a book by this page, rather than remembered
 */
function setRangeState(off, at, observed) {
    // Unknown prices as "on" does, so only a change of the answer reaches any price
    const changed = (rangesOff === true) !== off;
    rangesOff = off;
    if (observed) rangesObservedAt = at;
    if (changed) {
        // A band pushed before the switch says nothing after it, in either direction
        wireBands = new Map();
        valuesEpoch += 1;
    }
    rangeStateListener?.({ off, at, changed, observed });
}

/**
 * Take over the state another session or tab stored, unless this page's own books are newer news.
 * @param {boolean} off - Whether the ranges were off
 * @param {number} at - When that was seen
 * @returns {boolean} Whether it was taken
 */
export function adoptStoredRangeState(off, at) {
    if (typeof off !== 'boolean' || !Number.isFinite(at)) return false;
    // A stamp from the future (the clock stepped back) proves nothing against a book this page read
    if (rangesObservedAt !== null && !(at > rangesObservedAt && at <= Date.now())) return false;
    setRangeState(off, at, false);
    return true;
}

/**
 * Whether an object has anything in it.
 * @param {*} value - Any value
 * @returns {boolean} True for a non-empty array or object
 */
function isFilledObject(value) {
    return Boolean(value) && typeof value === 'object' && Object.keys(value).length > 0;
}

/** The one switch over every check of a price against the usual one; see {@link priceChecksOn} */
const PRICE_CHECKS_SETTING = 'market_priceChecks';

/**
 * Whether the player wants offers checked against the usual price at all, which only happens while the game has its
 * ranges off. Read here alone, by {@link holdToTrades} and {@link usualPriceBounds}, which every check goes through.
 * @returns {boolean}
 */
function priceChecksOn() {
    return config.getSetting?.(PRICE_CHECKS_SETTING) === true;
}

/** What the switch said when prices were last told to follow it */
let checksFollowed = false;

/**
 * Reprice everything after the switch: every price reads differently then and no order book says so, as when the
 * ranges go off or come back.
 */
function followPriceChecks() {
    const before = checksFollowed;
    checksFollowed = priceChecksOn();
    // Left out only where checks are off on both sides. While a character's settings are on their way the switch
    // reads off, so prices worked out in between are wrong for one who has it on, whoever came before
    if (rangesOff !== true || !(before || checksFollowed)) return;
    valuesEpoch += 1;
    rangeStateListener?.({ off: true, at: rangesObservedAt ?? 0, changed: true, observed: false });
}

config.onSettingChange?.(PRICE_CHECKS_SETTING, followPriceChecks);
// A character switch brings its own value and fires no change for it
config.onSettingsLoaded?.(followPriceChecks);

/**
 * Learn from an order book whether the ranges are on.
 *
 * With them on every book carries both band keys, an item with no value yet included (its bounds are 0). With
 * them off the message is `{ itemHrid, orderBooks }` and nothing else (live, 2026-12-27). A message that is
 * neither (one key, a key holding no list, no books) is malformed and changes nothing.
 * @param {Object|undefined} books - `marketItemOrderBooks`
 * @param {number} now - Arrival time
 */
function noteRangeState(books, now) {
    if (typeof books?.itemHrid !== 'string' || !isFilledObject(books.orderBooks)) return;
    const hasMins = 'priceBandMins' in books;
    const hasMaxs = 'priceBandMaxs' in books;
    if (!hasMins && !hasMaxs) setRangeState(true, now, true);
    else if (isFilledObject(books.priceBandMins) && isFilledObject(books.priceBandMaxs))
        setRangeState(false, now, true);
}

/**
 * Record the bands a `market_item_order_books_updated` message carries, and whether it carries any.
 *
 * The game sends `priceBandMins`/`priceBandMaxs` keyed by enhancement
 * level (as a string) beside the order books. A level whose bounds are missing,
 * non-positive or inverted is skipped rather than recorded.
 * @param {Object} data - `{ marketItemOrderBooks: { itemHrid, priceBandMins, priceBandMaxs } }`
 * @param {number} [now=Date.now()] - Arrival time
 * @returns {number} How many levels were recorded
 */
function applyOrderBookBands(data, now = Date.now()) {
    const books = data?.marketItemOrderBooks;
    noteRangeState(books, now);
    const itemHrid = books?.itemHrid;
    const mins = books?.priceBandMins;
    const maxs = books?.priceBandMaxs;
    if (typeof itemHrid !== 'string' || !mins || typeof mins !== 'object' || !maxs || typeof maxs !== 'object') {
        return 0;
    }
    let recorded = 0;
    for (const [level, min] of Object.entries(mins)) {
        const max = maxs[level];
        if (!(typeof min === 'number' && min > 0 && typeof max === 'number' && max >= min)) continue;
        wireBands.set(`${itemHrid}:${Number(level)}`, { min, max, at: now });
        recorded++;
    }
    return recorded;
}

/**
 * The game's pushed band for one item and level, while fresh.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {{min:number, max:number}|null}
 */
function wireBandFor(itemHrid, enhancementLevel) {
    const band = wireBands.get(`${itemHrid}:${enhancementLevel}`);
    if (!band || Date.now() - band.at > WIRE_BAND_TTL_MS) return null;
    return { min: band.min, max: band.max };
}

/**
 * The band the game itself sent for one item and level, while fresh and while the ranges are on. A computed band is a
 * guess about what the game accepts; this one is what it said.
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {{min:number, max:number}|null}
 */
export function sentBandFor(itemHrid, enhancementLevel = 0) {
    return rangesOff === true ? null : wireBandFor(itemHrid, enhancementLevel);
}

/**
 * The item's vendor sell price, or 0 when the item data is not at hand.
 * @param {string} itemHrid - Item HRID
 * @returns {number}
 */
function vendorPriceOf(itemHrid) {
    if (typeof dataManager?.getItemDetails !== 'function') return 0;
    const sellPrice = dataManager.getItemDetails(itemHrid)?.sellPrice;
    return typeof sellPrice === 'number' && sellPrice > 0 ? sellPrice : 0;
}

/** Answers what an item last really traded at; see {@link setTradedAverageSource} */
let tradedAverageOf = null;
/** Answers what an item usually costs, remembered from many market files; set beside it */
let usualPriceOf = null;

/**
 * Give this module the market file's trades. Set by the market API, which loads before this module and
 * cannot be imported here.
 *
 * They do two jobs. While the ranges are off they are what a quote is checked against ({@link holdToTrades}).
 * While they are on, nothing trades outside the game's band, so an average price paid outside the computed one
 * proves the real band reaches further on that side. A lone listing at an odd price proves nothing and is still
 * clamped.
 * @param {((itemHrid: string, enhancementLevel: number) => number|null)|null} source - The average price paid in
 *   a recent file, or null when too little traded to say
 * @param {((itemHrid: string, enhancementLevel: number) => number|null)|null} [usual] - What the item usually costs,
 *   or null when too few files said so. Net worth's reads only ({@link holdAbsurdAsk})
 */
export function setTradedAverageSource(source, usual = null) {
    tradedAverageOf = typeof source === 'function' ? source : null;
    usualPriceOf = typeof usual === 'function' ? usual : null;
}

/**
 * The average price really paid for an item, when the market file says enough to tell.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {number|null}
 */
function tradedAverage(itemHrid, enhancementLevel) {
    const paid = tradedAverageOf ? tradedAverageOf(itemHrid, enhancementLevel) : null;
    return paid > 0 ? paid : null;
}

/**
 * A figure held to what the item usually costs: one more than {@link ABSURD_ASK_FACTOR} times above it counts as it, or
 * as the standing buy offer where that is higher. The one rule for an ask and for the game's value.
 *
 * An offer to buy is money somebody has put down, so it speaks for a figure near it, a silly one too. All that can do is
 * let a figure stand that is there already, up to 10 times the offer: the answer is never above the figure.
 * @param {number} figure - The figure
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {number|null} [bid] - Best buy offer
 * @returns {number} The figure itself where no usual price is remembered
 */
function heldToUsual(figure, itemHrid, enhancementLevel, bid = null) {
    const usual = usualPriceOf?.(itemHrid, enhancementLevel);
    if (!(usual > 0)) return figure;
    const worth = Math.max(usual, bid > 0 ? bid : 0);
    return figure > worth * ABSURD_ASK_FACTOR ? worth : figure;
}

/**
 * An average paid or a game's value as net worth reads it: one more than {@link ABSURD_ASK_FACTOR} times above what the
 * item usually costs was lifted by trades at a silly price, and counts as that price. Every other reader gets the
 * figure as it is, and so does net worth where no usual price is remembered.
 * @param {number|null} figure - The figure, or null
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {number|null} [bid] - Best buy offer, where the figure is the answer and not what an offer is checked against
 * @returns {number|null}
 */
function believable(figure, itemHrid, enhancementLevel, bid = null) {
    return figure !== null && absurdAsksHeld() ? heldToUsual(figure, itemHrid, enhancementLevel, bid) : figure;
}

/**
 * The game's value of an item as net worth counts it: {@link marketValueFor}, with one that trades at a silly price
 * lifted read as what the item usually costs, or as a higher standing buy offer, while the game's ranges are off
 * ({@link heldToUsual}). Inside `withAbsurdAsksHeld` only.
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {{foreign?: boolean, bid?: number|null}} [options] - `foreign` as {@link marketValueFor} takes it; `bid` is the
 *   best buy offer
 * @returns {number|null}
 */
export function believableValueFor(itemHrid, enhancementLevel = 0, options = {}) {
    const value = marketValueFor(itemHrid, enhancementLevel, options);
    return rangesOff === true ? believable(value, itemHrid, enhancementLevel, options?.bid) : value;
}

/**
 * What is known of an item's worth beside its order book: the average paid and the game's value, those there are
 * (inside net worth, each as {@link believable} has it).
 *
 * A buy offer to be checked against them speaks for a figure that would be capped only where real trades back it: the
 * average paid is {@link near} it. A figure near such an offer then stands, and one further up counts as the offer. The
 * game's value alone backs nothing, and neither does an average far from the offer: both are what a fake sale lifts, and
 * the offer would be pulled up towards them.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {number|null} [bid] - The buy offer that is checked
 * @returns {number[]}
 */
function knownWorth(itemHrid, enhancementLevel, bid = null) {
    const paid = tradedAverage(itemHrid, enhancementLevel);
    const backed = bid > 0 && paid !== null && near(paid, bid);
    return [paid, marketValueFor(itemHrid, enhancementLevel)]
        .filter((price) => price !== null)
        .map((price) => {
            const worth = believable(price, itemHrid, enhancementLevel);
            if (worth === price || !backed) return worth;
            return near(price, bid) ? price : Math.max(worth, bid);
        });
}

/**
 * What an item usually goes for, as the check of a price the player is about to post reads it, whatever the price
 * checks switch says: the average paid, the game's value and the price remembered from past market files, those there
 * are. Of three the middle one, so one lifted or lowballed figure decides nothing. Of two, the higher for a sale and
 * the lower for a purchase, the side on which a slip costs the player.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {'buy'|'sell'} side - What the player is about to do
 * @returns {number|null} Null when nothing is known
 */
export function usualWorth(itemHrid, enhancementLevel, side) {
    refreshMarketValues();
    const figures = knownWorth(itemHrid, enhancementLevel);
    const remembered = usualPriceOf?.(itemHrid, enhancementLevel);
    if (remembered > 0) figures.push(remembered);
    figures.sort((a, b) => a - b);
    if (figures.length === 0) return null;
    if (figures.length === 3) return figures[1];
    return side === 'sell' ? figures[figures.length - 1] : figures[0];
}

/**
 * Whether two prices are within {@link WIDE_BAND_FACTOR} of each other.
 * @param {number} a - A price above 0
 * @param {number} b - A price above 0
 * @returns {boolean}
 */
function near(a, b) {
    return Math.max(a, b) <= Math.min(a, b) * WIDE_BAND_FACTOR;
}

/**
 * Hold a book's quotes to what the item is worth elsewhere, for valuing while the game's ranges are off and the
 * player has price checks on.
 *
 * Two figures say what an item is worth: the average paid in the market file and the last known value. A side more
 * than {@link WIDE_BAND_FACTOR} outside the span of the two is pulled to that distance and marked as an estimate:
 * it is no longer a price anyone offered. Neither figure alone may call a real offer false: ten sold into one low buy
 * offer put the average of an item worth 673K at 44,640 for an hour (live, 2026-12-28), and a value can lag a real
 * move. Two sides that agree get no pass: a few orders can put both at a false price. With neither figure to check
 * against, both sides are left as quoted: a price is never invented.
 *
 * Passes both through with the checks off, while the ranges are on or unknown (the band does this job), and for
 * another server's prices. A mark is only ever present when true, so the shape is unchanged for a side that is really on the book.
 * @param {number|null} ask - Best ask, or null
 * @param {number|null} bid - Best bid, or null
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {BookOptions} [options] - `foreign` passes the book through
 * @returns {{ask: number|null, bid: number|null, askEstimated?: true, bidEstimated?: true}}
 */
export function holdToTrades(ask, bid, itemHrid, enhancementLevel = 0, options = {}) {
    const book = { ask, bid };
    if (rangesOff !== true || options?.foreign || !priceChecksOn()) return book;
    const known = knownWorth(itemHrid, enhancementLevel, bid);
    if (known.length === 0) return book;
    const around = (worth) => bandFromValue(worth, enhancementLevel, vendorPriceOf(itemHrid), WIDE_BAND_FACTOR);
    const { min } = around(Math.min(...known));
    const { max } = around(Math.max(...known));
    const hold = (price) => (price > 0 ? Math.min(Math.max(price, min), max) : price);
    book.ask = hold(ask);
    book.bid = hold(bid);
    if (book.ask !== ask) book.askEstimated = true;
    if (book.bid !== bid) book.bidEstimated = true;
    return book;
}

/** An ask more than this far above what an item is known to be worth is no price to value by */
const ABSURD_ASK_FACTOR = 10;

/** How many {@link withAbsurdAsksHeld} calls are on the stack */
let absurdHoldDepth = 0;

/**
 * Run `fn` with absurd asks held ({@link holdAbsurdAsk}): `marketAPI.getPrice` answers with the held figure inside.
 * Only net worth enters it, for its totals; tooltips, profit, forms, warnings and badges read the offer as it stands.
 *
 * Synchronous only: the scope is global for its duration, so it must never be held across an await. Nesting is safe.
 * @template T
 * @param {() => T} fn - Synchronous callback
 * @returns {T} Whatever `fn` returns
 */
export function withAbsurdAsksHeld(fn) {
    absurdHoldDepth += 1;
    try {
        return fn();
    } finally {
        absurdHoldDepth -= 1;
    }
}

/**
 * Whether a price read right now may be a held one: inside {@link withAbsurdAsksHeld} with the ranges off. Every
 * cache such a price can land in, and that is also read outside the scope, keys on this.
 * @returns {boolean}
 */
export function absurdAsksHeld() {
    return absurdHoldDepth > 0 && rangesOff === true;
}

/**
 * An ask as net worth counts it while the game's ranges are off, whether or not the player has price checks on: one
 * more than {@link ABSURD_ASK_FACTOR} times above what the item usually costs counts as that price.
 *
 * What it usually costs is remembered from the market files (`api/usual-prices.js`), since trades at a silly price lift
 * both the average paid and the game's value. An ask that far above those two is held as well, but not below the
 * remembered price: a few sales to a lowball bid say little about a dear item. Until a price is remembered the two are
 * all there is: the larger of them, the one there is, or with neither the ask stays as quoted. A held ask never goes
 * below a standing buy offer, which is money somebody is paying: with a bid above that price, the bid is what the ask
 * is measured against and held to.
 * Another server's ask is never touched.
 * @param {number|null} ask - Best ask, or null
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {BookOptions & {bid?: number|null}} [options] - `foreign` passes the ask through; `bid` is the best buy offer
 * @returns {number|null}
 */
export function holdAbsurdAsk(ask, itemHrid, enhancementLevel = 0, options = {}) {
    if (rangesOff !== true || options?.foreign || !(ask > 0)) return ask;
    const bid = options?.bid > 0 ? options.bid : 0;
    const absurd = (worth) => ask > worth * ABSURD_ASK_FACTOR;
    const remembered = usualPriceOf?.(itemHrid, enhancementLevel) || 0;
    const usual = Math.max(remembered, bid);
    const held = heldToUsual(ask, itemHrid, enhancementLevel, bid);
    if (held !== ask) return held;
    const known = knownWorth(itemHrid, enhancementLevel);
    if (known.length === 0) return ask;
    const worth = Math.max(...known, bid);
    return absurd(worth) ? Math.min(ask, Math.max(worth, usual)) : ask;
}

/** What a player about to sell is told, by what does not add up; see {@link usualPriceBounds} */
const SALE_WARNINGS = {
    average: 'recent trades and the game’s own value are far apart: check the price before you sell',
    lowAsk: 'the lowest sell offer is far below the usual price: check the price before you sell',
    highAsk: 'the lowest sell offer is far above the usual price: check the price before you sell',
    lowBid: 'the best buy offer is far below the usual price: check the price before you sell',
    highBid: 'the best buy offer is far above the usual price: check the price before you sell',
    sides: 'the buy and sell offers are far apart, and nothing else says what is usual: check the price before you sell',
    unknown: 'nothing says what this usually sells for: check the price before you sell',
    skipped: 'a far lower sell offer was skipped: check the price before you sell',
    skippedStillLow:
        'a lower sell offer was skipped, and the price is still far below the usual price: check it before you sell',
};

/**
 * Which part of what is known about a price does not fit the rest.
 * @param {number|null} ask - Best ask
 * @param {number|null} bid - Best bid
 * @param {number[]} known - The average paid and the game's value, those there are
 * @returns {string|null} A key of {@link SALE_WARNINGS}, or null when it all agrees
 */
function saleDoubt(ask, bid, known) {
    if (known.length === 0) {
        if (!(ask > 0 && bid > 0)) return 'unknown';
        return near(ask, bid) ? null : 'sides';
    }
    const low = Math.min(...known);
    const high = Math.max(...known);
    if (!near(low, high)) return 'average';
    if (ask > 0 && ask * WIDE_BAND_FACTOR < high) return 'lowAsk';
    if (ask > low * WIDE_BAND_FACTOR) return 'highAsk';
    if (bid > 0 && bid * WIDE_BAND_FACTOR < high) return 'lowBid';
    if (bid > low * WIDE_BAND_FACTOR) return 'highBid';
    return null;
}

/**
 * How far from an item's usual price a sale may go, and whether the player should look twice first, while the
 * ranges are off and the game itself stops nothing. Says nothing for a player with price checks off.
 *
 * The usual price is the higher of the average paid and the game's value, since either can be pushed down but a
 * sale made too low cannot be taken back. Two sides of a book that agree prove nothing against them. Only with
 * neither is the book judged by itself: a bid has to come near the lowest ask. A lone side with nothing beside it
 * is followed, always with a warning.
 * @param {number|null} ask - Best ask
 * @param {number|null} bid - Best bid
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {{usual: number|null, floor: number, ceiling: number, warning: string|null}|null} The usual price (null
 *   when only the book speaks), the lowest bid and the highest ask that are still usual, and what to tell the player
 *   when the average, the value and the book do not agree or nothing says what is usual; null with price checks
 *   off, and while the ranges are on or unknown
 */
export function usualPriceBounds(ask, bid, itemHrid, enhancementLevel = 0) {
    if (rangesOff !== true || !priceChecksOn()) return null;
    refreshMarketValues();
    const known = knownWorth(itemHrid, enhancementLevel);
    const warning = SALE_WARNINGS[saleDoubt(ask, bid, known)] ?? null;
    if (known.length > 0) {
        const usual = Math.max(...known);
        return { usual, floor: usual / WIDE_BAND_FACTOR, ceiling: usual * WIDE_BAND_FACTOR, warning };
    }
    return {
        usual: null,
        floor: ask > 0 ? ask / WIDE_BAND_FACTOR : 0,
        ceiling: bid > 0 ? bid * WIDE_BAND_FACTOR : Infinity,
        warning,
    };
}

/** The most rows the game sends per side of a book */
const BOOK_ROWS = 20;

/**
 * The ids of the player's own active listings on one side. Filled and cancelled listings stay in the list while they
 * hold something to claim, and are not counted.
 * @param {boolean} isSell - Asks rather than bids
 * @returns {Set<number>}
 */
function ownListingIds(isSell) {
    return new Set(
        (dataManager.getMarketListings?.() || [])
            .filter(
                (listing) =>
                    listing.status === '/market_listing_status/active' &&
                    Boolean(listing.isSell) === isSell &&
                    listing.orderQuantity > (listing.filledQuantity || 0)
            )
            .map((listing) => listing.id)
    );
}

/** This many other listings, all within 10% of the lowest of them, are the market rather than bait */
export const GROUP_ROWS = 5;

/**
 * Whether every order at one price of a book side is the player's own active listing, so stepping past it would only
 * outbid or undercut themselves. Decided by listing id, never by price. False whenever that cannot be told: no order
 * there, or a full window of rows ending at that price (more, unseen orders may share it).
 * @param {Array<{listingId: number, price: number}>} rows - One side of a book, best first
 * @param {number} price - The price to look at
 * @param {boolean} isSell - Asks rather than bids
 * @returns {boolean}
 */
export function ordersAreOwn(rows, price, isSell) {
    const there = (rows || []).filter((row) => row.price === price);
    if (!(price > 0) || there.length === 0) return false;
    if (rows.length >= BOOK_ROWS && rows[BOOK_ROWS - 1]?.price === price) return false;

    const own = ownListingIds(isSell);
    return there.every((row) => own.has(row.listingId));
}

/**
 * Whether a new sell listing that follows the book steps one price under the lowest offer: the player undercuts, and
 * that offer is not their own.
 * @param {Object|null|undefined} book - The order book at the item's level
 * @param {boolean} undercut - Whether the player undercuts the offer they list beside
 * @returns {boolean}
 */
export function sellStepsDown(book, undercut) {
    const asks = book?.asks || [];
    return undercut && !ordersAreOwn(asks, asks[0]?.price, true);
}

/**
 * The price a new sell listing goes in at when it follows the lowest offer, nothing passed over.
 * @param {Object|null|undefined} book - The order book at the item's level
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {boolean} [undercut=false] - Whether the player undercuts
 * @returns {number|null} Null with no offers
 */
export function followedSellPrice(book, enhancementLevel = 0, undercut = false) {
    const lowest = book?.asks?.[0]?.price;
    if (!(lowest > 0)) return null;
    return sellStepsDown(book, undercut) ? nextPriceDown(lowest, enhancementLevel) : lowest;
}

/**
 * What a new sell listing goes in at when the lowest sell offer is too far below the usual price to follow, which
 * only happens while the game has its ranges off, and only for a player who turned on price checks and, under it, "Skip
 * sell offers far below the usual price". The one place that setting is read, so the hand-opened form and Bulk Sell cannot disagree.
 *
 * Offers under the usual range are passed over, the player's own included, unless a tight group starts there: at
 * least {@link GROUP_ROWS} listings within 10% of its lowest price, the player's own not counted, is the market
 * however far the usual price lags behind it. The listing goes in beside the first offer that starts such a group or
 * is near the usual price, or at the usual price when there is none.
 * @param {Object|null|undefined} book - The order book at the item's level
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {boolean} [undercut=false] - Whether the player undercuts the offer they list beside
 * @returns {{price: number, floor: number, beside: Object|null, warning: string}|null} The price, the lowest price
 *   a form may still show (above every offer passed over, never above the price), the offer it was taken from, and
 *   what to tell the player; null when the lowest offer is followed as it is: the setting off, ranges on, a
 *   believable offer, a group that starts at it, no offers, or nothing but the book to judge it by
 */
export function listingPastLowAsk(book, itemHrid, enhancementLevel = 0, undercut = false) {
    const asks = book?.asks || [];
    const lowest = asks[0]?.price;
    if (!(lowest > 0)) return null;
    const bounds = usualPriceBounds(lowest, book.bids?.[0]?.price ?? null, itemHrid, enhancementLevel);
    if (!bounds?.usual || lowest >= bounds.floor) return null;
    if (!config.getSetting('market_skipLowSellOffers')) return null;
    const { usual, floor, ceiling } = bounds;
    const own = ownListingIds(true);
    const startsGroup = ({ price }) =>
        asks.filter((row) => !own.has(row.listingId) && row.price >= price && row.price * 10 <= price * 11).length >=
        GROUP_ROWS;
    const beside = asks.find((row) => (row.price < floor ? startsGroup(row) : row.price <= ceiling)) ?? null;
    if (!beside) {
        // The highest price an order can carry that is not above the usual one
        const price = nextPriceDown(Math.floor(usual) + 1, enhancementLevel);
        return { price, floor, beside, warning: SALE_WARNINGS.skipped };
    }
    if (beside.price === lowest) return null;
    // Beside a group under the usual range, all a form may not show is what was passed over
    const stillLow = beside.price < floor;
    const atLeast = stillLow ? Math.max(...asks.map((row) => row.price).filter((p) => p < beside.price)) + 1 : floor;
    const below = nextPriceDown(beside.price, enhancementLevel);
    const steps = undercut && below >= atLeast && !ordersAreOwn(asks, beside.price, true);
    const price = steps ? below : beside.price;
    return {
        price,
        floor: Math.min(atLeast, price),
        beside,
        warning: stillLow ? SALE_WARNINGS.skippedStillLow : SALE_WARNINGS.skipped,
    };
}

/**
 * The average price paid, when it falls outside a computed band.
 * @param {{min:number, max:number}|null} band - The computed band
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {number|null} Null when the trades agree with the band, or say nothing
 */
function contradictingAverage(band, itemHrid, enhancementLevel) {
    const paid = band ? tradedAverage(itemHrid, enhancementLevel) : null;
    return paid !== null && (paid < band.min || paid > band.max) ? paid : null;
}

/**
 * A computed band, with the side real trades went past moved out to the measured width. The other side stays,
 * since those trades say nothing about it, and the width is capped so a few odd trades cannot open the range.
 * @param {{min:number, max:number}|null} band - The computed band
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {{min:number, max:number}|null}
 */
function widenedToTrades(band, itemHrid, enhancementLevel) {
    const paid = contradictingAverage(band, itemHrid, enhancementLevel);
    if (paid === null) return band;
    const value = marketValueFor(itemHrid, enhancementLevel);
    const wide = bandFromValue(value, enhancementLevel, vendorPriceOf(itemHrid), WIDE_BAND_FACTOR);
    if (!wide) return band;
    return paid < band.min ? { min: wide.min, max: band.max } : { min: band.min, max: wide.max };
}

/**
 * The tradable range of one item at one level: the game's own pushed band while
 * fresh, else the band computed from the value (memoised per value map) and
 * widened to the item's real trades when they contradict it.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {BookOptions} [options] - `foreign` yields no band (the bands are the page server's)
 * @returns {{min:number, max:number}|null} Null while the game has its ranges off: it takes any price
 */
function bandFor(itemHrid, enhancementLevel, options = {}) {
    if (options?.foreign || rangesOff === true) return null;
    return (
        wireBandFor(itemHrid, enhancementLevel) ??
        widenedToTrades(computedBand(itemHrid, enhancementLevel), itemHrid, enhancementLevel)
    );
}

/**
 * The usual band around an item's value, memoised per value map.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {{min:number, max:number}|null}
 */
function computedBand(itemHrid, enhancementLevel) {
    let perLevel = bandCache.get(itemHrid);
    if (perLevel === undefined) {
        perLevel = [];
        bandCache.set(itemHrid, perLevel);
    }
    let band = perLevel[enhancementLevel];
    if (band === undefined) {
        band = bandFromValue(marketValueFor(itemHrid, enhancementLevel), enhancementLevel, vendorPriceOf(itemHrid));
        perLevel[enhancementLevel] = band;
    }
    return band;
}

/**
 * Clamp one price into the item's tradable range, when one is known: what the game accepts, or lets match.
 *
 * The single-price face of {@link reconcileBook}: a present price parked
 * outside the band is pulled to the nearest edge (as far as an order could
 * actually reach); a missing price stays missing — this never invents a
 * price, so callers that treat null as "no market" keep that meaning.
 * Pass-through when the item has no band (no pushed band and no official value), and for every item
 * while the game has its ranges off. What a quote is worth believing then is {@link holdToTrades}'s question.
 *
 * @param {number|null} price - A raw ask or bid
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {BookOptions} [options] - `foreign` skips the band (another server's price)
 * @returns {number|null} The price, banded when a band is known
 */
export function clampToBand(price, itemHrid, enhancementLevel = 0, options = {}) {
    if (typeof price !== 'number') return price ?? null;
    // A non-positive price is never a real quote: 0 falls below the
    // marketplace's price grid (whose minimum step snaps anything at or below
    // it up to 2), and a negative price is not a price at all. Treat both as
    // absent rather than clamp them into the band — clamping 0 up to band.min,
    // or a negative up to it, would fabricate a price no order ever offered,
    // and letting a negative pass through unclamped is no better.
    if (price <= 0) return null;
    // Self-sufficient: direct order-book consumers call this without going
    // through getPrice, and a clamp against an empty cache would be a no-op.
    // The refresh is throttled and version-guarded, so this is cheap.
    refreshMarketValues();
    const band = bandFor(itemHrid, enhancementLevel, options);
    if (!band) return price;
    return Math.min(Math.max(price, band.min), band.max);
}

/**
 * Reconcile a raw order-book ask/bid pair against the official value.
 *
 * A pass-through when the item has neither an official value nor a pushed band.
 * Otherwise each present side is clamped into the tradable range (a stale price
 * parked outside it is pulled to the nearest edge, which is as far as an order
 * could actually reach), and a missing side is filled with the value itself — so
 * an item with an empty book is still priced the way the game prices it. With a
 * pushed band but no value, present sides are clamped and a missing side stays
 * missing.
 *
 * While the game has its ranges off a present side is taken as it is or, with price checks on, held to the item's
 * real trades and last value ({@link holdToTrades}); a held side is an estimate, and is sourced as one. A missing side
 * is still estimated, either way: at the average paid when the market file has one (the value map may no longer be
 * refreshed), else at the value, and never on the wrong side of the quote that is there.
 *
 * @param {number|null} ask - Raw best ask
 * @param {number|null} bid - Raw best bid
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {BookOptions} [options] - `foreign` passes the book through untouched (another server's prices);
 *   `askEstimated`/`bidEstimated` as getPrice() answered them, for a side it already held
 * @returns {{ask:number|null, bid:number|null, askSource:string|null, bidSource:string|null}}
 *   Each `*Source` is `'book'` when the side came from the live order book (clamped or not),
 *   `'value'` when it was filled in from the official value map (or held to it, with the ranges off), and `null` when there is no
 *   price at all. Callers that must distinguish a real quote from an estimate read these —
 *   without them a value-filled side is indistinguishable from a genuine listing, and every
 *   "no market data" signal downstream silently stops firing.
 */
export function reconcileBook(ask, bid, itemHrid, enhancementLevel = 0, options = {}) {
    // A side of exactly 0 is never a real quote (see clampToBand), so it is
    // treated the same as a missing side throughout — sourced as 'value' below
    // rather than clamped up to band.min, which would fabricate a price no
    // order ever offered.
    const sourceOf = (x) => (typeof x === 'number' && x > 0 ? 'book' : null);
    const value = marketValueFor(itemHrid, enhancementLevel, options);
    if (rangesOff === true && !options?.foreign) {
        return reconcileWithoutRange(ask, bid, itemHrid, enhancementLevel, options);
    }
    const band = bandFor(itemHrid, enhancementLevel, options);
    // What an empty side is estimated at: the value, unless real trades sit outside the usual range around it
    const usual = options?.foreign ? null : computedBand(itemHrid, enhancementLevel);
    const estimate = contradictingAverage(usual, itemHrid, enhancementLevel) ?? value;
    if (!band) return { ask, bid, askSource: sourceOf(ask), bidSource: sourceOf(bid) };
    const clamp = (x) => (typeof x === 'number' && x > 0 ? Math.min(Math.max(x, band.min), band.max) : null);
    const askIsBook = typeof ask === 'number' && ask > 0;
    const bidIsBook = typeof bid === 'number' && bid > 0;
    // A pushed band can arrive for an item with no value in the map: clamp what
    // the book has, but there is nothing to fill a missing side with
    const sourceFor = (isBook) => (isBook ? 'book' : value === null ? null : 'value');
    return {
        ask: askIsBook ? clamp(ask) : estimate,
        bid: bidIsBook ? clamp(bid) : estimate,
        askSource: sourceFor(askIsBook),
        bidSource: sourceFor(bidIsBook),
    };
}

/**
 * {@link reconcileBook} while the game has its ranges off.
 * @param {number|null} rawAsk - Raw best ask
 * @param {number|null} rawBid - Raw best bid
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {BookOptions} options - Which sides are held already
 * @returns {{ask:number|null, bid:number|null, askSource:string|null, bidSource:string|null}}
 */
function reconcileWithoutRange(rawAsk, rawBid, itemHrid, enhancementLevel, options) {
    const quoted = (x) => (typeof x === 'number' && x > 0 ? x : null);
    const held = holdToTrades(quoted(rawAsk), quoted(rawBid), itemHrid, enhancementLevel);
    const { ask, bid } = held;
    // Trades at a silly price outlive the offer, so net worth reads what they leave as it reads the offer
    const estimate = believable(
        tradedAverage(itemHrid, enhancementLevel) ?? marketValueFor(itemHrid, enhancementLevel),
        itemHrid,
        enhancementLevel
    );
    const estimated = estimate === null ? null : 'value';
    return {
        // Nobody sells below a standing bid or buys above a standing ask, so an estimate stops at the quote
        ask: ask ?? (estimate === null ? null : Math.max(estimate, bid ?? 0)),
        bid: bid ?? (estimate === null ? null : Math.min(estimate, ask ?? Infinity)),
        askSource: ask === null ? estimated : held.askEstimated || options?.askEstimated ? 'value' : 'book',
        bidSource: bid === null ? estimated : held.bidEstimated || options?.bidEstimated ? 'value' : 'book',
    };
}

/**
 * Apply a pushed `market_item_values_updated` payload.
 *
 * The map is otherwise only re-read out of localStorage on the throttle above,
 * so between a value refresh and the next read every price this module produces
 * is stale — for the whole session if the game writes the compressed blob once
 * and then only pushes. Handling the message closes that window: the map is
 * swapped, the version bumped, and the derived band cache — the only thing here
 * memoised across a map — dropped so it recomputes against the new values.
 *
 * Both fields are required, the map must carry at least one entry, and — once
 * a version is already cached — the payload's version must not be older than
 * it. Each of the three is a shape the game is never expected to send but a
 * malformed or reordered push could: an empty `marketItemValues` (`{}` is a
 * truthy object, so it slips past a plain `!values` check) would otherwise
 * swap in a cache that prices nothing; an array or string equally passes
 * `typeof === 'object'`/`'string'` naively but carries nothing keyed by item
 * hrid either. A payload failing any of these is ignored rather than applied,
 * so a partial, malformed, or out-of-order push cannot blank out or downgrade
 * pricing.
 *
 * The message and its payload shape were learnt from MWITools (CC-BY-NC-SA-4.0)
 * — see `third-party/mwitools/`.
 *
 * @param {{marketValuesVersion?: number, marketItemValues?: Object}} payload - Message payload
 * @returns {boolean} True when the cache was swapped
 */
export function applyMarketValuesMessage(payload) {
    const values = payload?.marketItemValues;
    if (!values || typeof values !== 'object' || Array.isArray(values)) return false;
    if (Object.keys(values).length === 0) return false;
    const version = payload.marketValuesVersion ?? null;
    if (version !== null && cache.version !== null && version < cache.version) return false;
    cache = { version, values };
    bandCache = new Map();
    valuesEpoch += 1;
    // The pushed map is newer than anything localStorage holds, so restart the
    // throttle window rather than letting the next price query re-read over it.
    lastRefresh = Date.now();
    return true;
}

// Global market data, not one character's, so this is not re-armed on a switch.
// This module sits under market-data.js and so under nearly every pricing path;
// the typeof guard keeps a suite that mocks dataManager with only the two
// methods its own subject calls from failing at import time.
if (typeof dataManager?.on === 'function') {
    dataManager.on('market_item_values_updated', (payload) => applyMarketValuesMessage(payload));
    dataManager.on('market_item_order_books_updated', (data) => applyOrderBookBands(data));
}

/** Reset the cache and refresh throttle. Tests only. */
export function _resetMarketValues() {
    tradedAverageOf = null;
    usualPriceOf = null;
    cache = { version: null, values: null };
    valuesEpoch += 1;
    bandCache = new Map();
    wireBands = new Map();
    rangesOff = null;
    rangesObservedAt = null;
    rangeStateListener = null;
    lastRefresh = 0;
    lastEmptyRead = null;
}
