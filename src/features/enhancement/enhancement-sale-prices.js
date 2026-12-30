/**
 * What a run's piece sold for while it ran
 *
 * A session keeps the market's bid and ask for its piece at two moments, in `salePrices`:
 *
 * - `start`: at its start level, written once, when the run starts;
 * - `end`: at the level in hand, replaced with every attempt in the same step and save as the attempt itself. It
 *   needs no hook at the end of a run, and one closed later at load keeps the price of its last attempt.
 *
 * Each is `{ level, at, ask, bid }`, a side nobody stands on null: never 0, and never the estimate the game's value
 * map fills an empty side with. Nothing is saved from an old copy of the market: a run with no price shows none, a
 * false one would show as a profit. The pair is stored rather than one figure so the player's own Sell side still
 * decides.
 *
 * Both are of the session's own run, whatever is merged into it, so nothing that merges, splits or folds sessions has
 * to know of them: every copy of a run carries the start it was made with, and its end goes with the attempts that
 * decide which copy stands. Where a chain of merged runs began is read off the runs themselves (`mergedParts`). A build
 * that does not know the field carries it along and leaves `end` as it was, so {@link savedSalePrices} takes neither
 * price unless it belongs to where the session stands.
 */

import marketAPI from '../../api/marketplace.js';
import { getIronCowValue } from '../../utils/ironcow-valuation.js';
import { getPricingMode } from '../../utils/market-data.js';
import { reconcileBook, refreshMarketValues } from '../../utils/market-values.js';
import { patientTickPrice } from '../../utils/patient-tick.js';
import { partsOf, unrecordedRuns } from '../../utils/session-marks.js';
import { standingLevel } from './enhancement-session.js';

/** How far the end price may trail the last attempt: they are written together, bar a clock set back meanwhile */
const SAME_ATTEMPT_MS = 60_000;

/**
 * How old a price may be and still be one of now. The game writes its market file about hourly and the market API holds
 * a copy for 15 minutes, so a price up to an hour and a quarter old is the newest there is; the rest is for a file or a
 * fetch that comes late. Past it the API is serving an expired copy (offline, or refused).
 */
const MAX_PRICE_AGE_MS = 2 * 60 * 60 * 1000;

/**
 * @typedef {Object} SalePrice
 * @property {number} level
 * @property {number} at - Epoch ms
 * @property {number|null} ask - Null when nobody sells
 * @property {number|null} bid - Null when nobody buys
 */

/**
 * The market's own two prices of a piece now, no custom price and no Iron Cow value among them.
 * @param {string} itemHrid
 * @param {number} level
 * @returns {SalePrice|null} Null while the market is not loaded or this price is old, unless an order book opened since
 *   says it anew: neither tells who sells or buys now
 */
export function readMarketPair(itemHrid, level) {
    if (!marketAPI.isLoaded?.()) return null;
    // A stamp ahead of the clock says no more of now than one as far behind
    if (!(Math.abs(Date.now() - marketAPI.getPriceTimestamp(itemHrid, level)) <= MAX_PRICE_AGE_MS)) return null;
    refreshMarketValues();
    const quote = marketAPI.getPrice(itemHrid, level);
    const book = reconcileBook(quote?.ask ?? null, quote?.bid ?? null, itemHrid, level, {
        foreign: marketAPI.liveSourced === true,
        askEstimated: quote?.askEstimated === true,
        bidEstimated: quote?.bidEstimated === true,
    });
    return {
        level,
        at: Date.now(),
        ask: book.askSource === 'book' ? book.ask : null,
        bid: book.bidSource === 'book' ? book.bid : null,
    };
}

/** {@link readMarketPair}, where a failure must not cost the attempt being recorded */
function pairOrNull(itemHrid, level) {
    try {
        return readMarketPair(itemHrid, level);
    } catch (error) {
        console.error('[EnhancementSalePrices] Reading the market failed:', error);
        return null;
    }
}

/**
 * Save the price of the piece a new run starts with. Only for a session just made: later it would be a wrong one.
 * @param {Object} session - Mutated
 */
export function noteStartPrice(session) {
    const start = pairOrNull(session.itemHrid, session.startLevel);
    if (start) session.salePrices = { start, end: null };
}

/**
 * Save the price of the piece in hand after an attempt seen live, at the session's level now.
 * @param {Object} session - Mutated
 */
export function noteEndPrice(session) {
    const end = pairOrNull(session.itemHrid, session.currentLevel);
    if (end) session.salePrices = { start: session.salePrices?.start ?? null, end };
}

/** The price saved when a session's chain of runs began, its own or that of the run merged into it that ran first */
function chainStartPrice(session) {
    const first = partsOf(session).reduce((best, part) => (best?.startTime <= part.startTime ? best : part), null);
    if (first && first.startTime === session.startTime) return chainStartPrice(first);
    // A run merged by a build that kept no record may be where it began
    return unrecordedRuns(session).size > 0 ? null : session.salePrices?.start;
}

/**
 * The two prices a session was recorded with.
 * @param {Object} session
 * @returns {{start: SalePrice, end: SalePrice}|null} Null unless both are there and are of this run's own two ends
 */
export function savedSalePrices(session) {
    const start = chainStartPrice(session);
    const end = session.salePrices?.end;
    if (!start || !end) return null;
    if (start.level !== session.startLevel || end.level !== standingLevel(session)) return null;
    if (end.at < (session.lastAttempt?.timestamp || 0) - SAME_ATTEMPT_MS) return null;
    return { start, end };
}

/**
 * What a piece sold for at a saved price, on the player's own Sell side: the reading `getItemPriceInfo` makes of
 * today's market, less what is only true of today. No custom price is applied, and the patient tick is not pulled back
 * into the item's price range, whose bounds then are not known: a difference of one tick at most.
 * @param {string} itemHrid
 * @param {SalePrice} saved
 * @returns {number|null}
 */
export function salePriceFrom(itemHrid, saved) {
    const ironCow = getIronCowValue(itemHrid, saved.level);
    if (ironCow) return ironCow.price;
    const { ask, bid, level } = saved;
    if (getPricingMode('profit', 'sell') !== 'ask') return bid;
    return patientTickPrice(ask, 'sell', 'ask', { ask, bid, enhancementLevel: level });
}
