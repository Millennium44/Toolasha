/**
 * Estimated Listing Age Module
 *
 * Estimates creation times for all market listings using listing ID interpolation
 * - Collects known listing IDs with timestamps (from your own listings)
 * - Uses linear interpolation/regression to estimate ages for unknown listings
 * - Displays estimated ages on the main Market Listings (order book) tab
 */

import { syncListingScroll, releaseListingScroll } from './market-mobile-layout.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import { onSyncPullApplied, registerSyncMerge } from '../../utils/sync-merge-registry.js';
import marketAPI from '../../api/marketplace.js';
import { formatRelativeTime } from '../../utils/formatters.js';
import { showsOrderBookAge, formatListingTimestamp } from './listing-age-display.js';
import { readScoped } from '../../utils/character-key.js';
import { GAME } from '../../utils/selectors.js';
import { parseGameNumber, gameDigitsSource } from '../../utils/number-parser.js';
import { parseQuantityCell, quantityShownAs } from '../../utils/listing-quantity.js';
import { listingIdsByRow } from '../../utils/listing-row-ids.js';
import listingArchive, { listingTime } from './listing-archive.js';
import { serverNow } from '../../core/server-clock.js';

/** Store both halves of the old shared key live in */
const LISTINGS_STORE = 'marketListings';
/** The game's status for a listing still open; any other status says how it ended */
const ACTIVE_LISTING_STATUS = '/market_listing_status/active';
/** The game's statuses for a listing that ended (filled, cancelled, expired) */
const ENDED_LISTING_STATUSES = new Set([
    '/market_listing_status/filled',
    '/market_listing_status/cancelled',
    '/market_listing_status/expired',
]);

/**
 * The log of *your* listings — full records, one set per character.
 *
 * Scoped, because it is what the Market History table shows and what the order
 * book highlights green: another character's listing ids matched against the
 * book would claim its rows as yours.
 */
const LISTINGS_BASE = 'marketListingTimestamps';

/**
 * Bare `{id, timestamp}` points used only to date *other* people's listings.
 *
 * Global, because a listing id means the same thing to every character — this
 * is calibration data, not anybody's history, and splitting it per character
 * would halve the accuracy of both.
 */
const ANCHORS_KEY = 'marketListingAnchors';

/**
 * Per-listing deletion tombstones, scoped like the log they speak for.
 *
 * A deletion is the one fact a growth-only record cannot carry: the log's fold
 * is a union by id, so a row deleted here and pushed came straight back on the
 * next pull from a peer that still had it — and "Clear History", which the
 * dialog calls permanent, came back with it. The tombstones are a second key
 * rather than a field on the log because the log is a bare array that the
 * history viewer, the CSV export and the backup importer all read as one.
 *
 * Spelled apart from {@link LISTINGS_BASE} and {@link ANCHORS_KEY} so no
 * scoped-base matcher can reach across from one to another.
 */
const GRAVES_BASE = 'marketListingGraves';

/**
 * How long a listing deletion is remembered.
 *
 * Long enough to outlive any plausible gap between two devices syncing, short
 * enough that the map does not grow without bound. Same figure, for the same
 * reason, as the custom inventory tabs' tombstones.
 */
const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Cap on remembered single deletions, newest kept — a fifth of the log's own cap. Those a Clear History made
 * (ids at or below the watermark) are capped apart, at the log's own cap: a clear names the whole log.
 */
const MAX_LISTING_TOMBSTONES = 1000;

/**
 * Cap on the shared anchor pool.
 *
 * The estimator interpolates/regresses over id→time, so what it benefits from
 * is coverage across the id range, not raw point count — a few thousand points
 * spread over the range estimate just as well as ten times that many packed
 * densely in one region. Bounded so the pool can grow indefinitely at runtime
 * without the stored array or the per-lookup scan becoming a problem.
 */
const ANCHOR_POOL_MAX = 3000;

/**
 * How far back the personal listing log reaches, measured from the newest
 * listing in it.
 *
 * The log used to keep every listing for life: every batch re-sorted it and
 * rebuilt the estimation points over it, and a busy trader's grew without
 * bound. Measured from the newest listing rather than from the clock so a
 * character that has not listed in a while keeps the history it has until it
 * lists again. Your own still-active listings are never dropped, whatever
 * their age. What leaves the log is not lost: it moves into the listing archive
 * (`listing-archive.js`) first, which the Market History table reads and the
 * age estimate does not.
 */
const LISTING_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** At most this many personal listings are kept — the newest; active ones are never dropped */
const LISTING_RETENTION_MAX = 5000;

/**
 * How many recorded listings buy one retention pass.
 *
 * Retention is a full scan of the log — up to LISTING_RETENTION_MAX entries,
 * with a sort when the cap bites — and it used to run on every batch, including
 * the one-listing batches a status update produces. Nothing it drops is
 * time-critical (the oldest entries are already outside the estimation window),
 * so it runs once every so many recorded listings and again on the debounced
 * save, which is the last moment before the log is written out.
 */
const RETENTION_SWEEP_EVERY = 200;

/** An order book older than this is dropped from the cache, in memory and as stored */
const ORDER_BOOK_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How many items' order books the cache holds; the least recently seen go first */
const ORDER_BOOK_CACHE_MAX_ITEMS = 200;

/**
 * How many rows a side keeps when the cache is written out.
 *
 * What is read back from a stored book is its top: the top competing order
 * of each side for the My Listings price/age columns, the top ask for the
 * marketplace dropdown. The full twenty rows the game sends per side are
 * only ever read for the book currently open, which arrives fresh over the
 * socket before its table is even drawn — so the whole book is kept in
 * memory and only its head is persisted.
 */
const ORDER_BOOK_PERSISTED_ROWS = 10;

/** How long listing events are gathered before the log is saved once */
const LISTING_SAVE_DEBOUNCE_MS = 250;

/**
 * How long order-book messages are gathered before the age column is redrawn.
 *
 * Opening an item sends one message per enhancement level — about twenty in
 * a row — and each used to clear and rebuild every age column on the page.
 * The book is stashed the moment it arrives; only the DOM pass waits.
 */
const ORDER_BOOK_REPAINT_MS = 50;

/**
 * Anchor points from the RWI script author's data, for a fresh install that has
 * no listings of its own to interpolate between.
 */
const SEED_ANCHORS = [
    { id: 106442952, timestamp: 1763409373481 },
    { id: 106791533, timestamp: 1763541486867 },
    { id: 107530218, timestamp: 1763842767083 },
    { id: 107640371, timestamp: 1763890560819 },
    { id: 107678558, timestamp: 1763904036320 },
];

/**
 * Two listing logs folded into one, by id, the second winning on a clash.
 *
 * The second argument is the fresher view — the in-memory log, which has
 * seen every status update this tab has — so its copy of a listing stands;
 * listings only the first side knows about (another tab's, an import's,
 * one written before a failed read) are kept rather than overwritten. The
 * same fold serves a sync pull, where the first argument is this device's
 * stored log and the second is the one coming down.
 * @param {Array<Object>} base - Listings, typically as stored
 * @param {Array<Object>} fresh - Listings, typically in memory
 * @returns {Array<Object>} Merged, sorted by id
 */
function mergeListingLogs(base, fresh) {
    const byId = new Map();
    for (const listing of base || []) {
        if (listing && typeof listing.id === 'number') byId.set(listing.id, listing);
    }
    for (const listing of fresh || []) {
        if (listing && typeof listing.id === 'number') byId.set(listing.id, listing);
    }
    return [...byId.values()].sort((a, b) => a.id - b.id);
}

/**
 * How far along a copy of a listing is, for the folds of the live log: filled or cancelled over everything else,
 * then more filled, then expired over open.
 *
 * `expired` is not final here: it is read off a My Listings row and can be stamped on the wrong listing, so an open
 * copy with more filled outranks it. The two open statuses ('active', 'unknown') count the same: this page moves a
 * listing between them in both directions.
 *
 * Not the archive's `listingRevision`, whose scale stored
 * tombstones compare.
 * @param {Object} listing - Log row
 * @returns {number} Higher is further along
 */
function heldProgress(listing) {
    const final = listing.status === 'filled' || listing.status === 'canceled';
    return (final ? 1e15 : 0) + (Number(listing.filledQuantity) || 0) * 4 + (listing.status === 'expired' ? 2 : 0);
}

/**
 * {@link heldProgress} between two devices: at the same count, 'active' stands over 'unknown'.
 * @param {Object} listing - Log row
 * @returns {number} Higher is further along
 */
function syncProgress(listing) {
    return heldProgress(listing) + (listing.status === 'active' ? 1 : 0);
}

/**
 * {@link mergeListingLogs} for the stored log and the one in memory. Memory stands on a tie, but a stored copy that
 * is further along wins: a sync pull or another tab can store a fill this page has not seen, and memory's older
 * copy must not be written back over it. The later import stamp stands whichever copy won.
 * @param {Array<Object>} stored - The log as stored
 * @param {Array<Object>} held - The log in memory
 * @returns {Array<Object>} Merged, sorted by id; a row memory wins is memory's own object
 */
function mergeHeldListings(stored, held) {
    const storedById = new Map();
    for (const row of stored || []) if (row && typeof row.id === 'number') storedById.set(row.id, row);
    const rows = (held || []).map((row) => {
        const other = row && storedById.get(row.id);
        if (!other || other === row) return row;
        const winner = heldProgress(other) > heldProgress(row) ? other : row;
        const stamps = [other.importedAt, row.importedAt].filter(Number.isFinite);
        if (stamps.length === 0) return winner;
        const importedAt = Math.max(...stamps);
        return winner.importedAt === importedAt ? winner : { ...winner, importedAt };
    });
    return mergeListingLogs(stored, rows);
}

/**
 * How many imports' restore stamps the tombstone record keeps — the newest. A
 * stamp only has to outlive the tombstones it cancels, which are no newer than
 * it and age out within {@link TOMBSTONE_MAX_AGE_MS}, so this is how many
 * imports one month may hold, far past how often anyone re-imports a log.
 */
const MAX_RESTORE_STAMPS = 10;

/**
 * Restore stamps as a list of `{at, ids}`, one per import. The map
 * `{id: at}` an earlier build of this branch wrote is regrouped by stamp.
 * @param {*} restored - A record's `restored`
 * @returns {Array<{at: number, ids: Array<number>}>}
 */
function restoreStampsOf(restored) {
    if (Array.isArray(restored)) {
        return restored
            .filter((stamp) => stamp && Array.isArray(stamp.ids))
            .map((stamp) => ({ at: Number(stamp.at) || 0, ids: stamp.ids.map(Number).filter(Number.isFinite) }));
    }
    if (!restored || typeof restored !== 'object') return [];
    const byAt = new Map();
    for (const [id, at] of Object.entries(restored)) {
        const when = Number(at) || 0;
        if (!byAt.has(when)) byAt.set(when, []);
        byAt.get(when).push(Number(id));
    }
    return [...byAt].map(([at, ids]) => ({ at, ids: ids.filter(Number.isFinite) }));
}

/**
 * The tombstone record's parts, absent ones included.
 *
 * @param {*} record - A stored or downloaded tombstone record
 * @returns {{removed: Object<string, number>, restored: Array<{at: number, ids: Array<number>}>,
 *   clearedThrough: number}}
 */
function gravesOf(record) {
    const removed = record?.removed;
    return {
        removed: removed && typeof removed === 'object' ? removed : {},
        restored: restoreStampsOf(record?.restored),
        clearedThrough: Number(record?.clearedThrough) || 0,
    };
}

/**
 * Two lists of restore stamps as one: stamps of the same moment unioned, the newest
 * {@link MAX_RESTORE_STAMPS} kept, and each holding at most {@link LISTING_RETENTION_MAX}
 * ids — the highest, which are the newest listings — since the log keeps no more rows
 * than that. Aging is the caller's (see {@link agedGraves}).
 * @param {Array<Array<{at: number, ids: Array<number>}>>} sources - Stamp lists
 * @returns {Array<{at: number, ids: Array<number>}>} Newest first
 */
function mergeRestoreStamps(sources) {
    const byAt = new Map();
    for (const source of sources) {
        for (const { at, ids } of source) {
            if (!byAt.has(at)) byAt.set(at, new Set());
            for (const id of ids) byAt.get(at).add(id);
        }
    }
    return [...byAt]
        .sort((a, b) => b[0] - a[0])
        .slice(0, MAX_RESTORE_STAMPS)
        .map(([at, ids]) => ({
            at,
            ids: [...ids].sort((a, b) => a - b).slice(-LISTING_RETENTION_MAX),
        }));
}

/**
 * Per id, the latest of two stamp maps, less what `cancelled` takes back, and capped to the newest. Aging is
 * the caller's (see {@link agedGraves}).
 * @param {Array<Object<string, number>>} sources - Stamp maps
 * @param {(id: string, at: number) => boolean} cancelled - Dropped before the cap, so a cancelled stamp
 *   cannot push a live one out of it
 * @param {number} clearedThrough - The clear watermark; ids it covers have a cap of their own
 * @returns {Object<string, number>}
 */
function newestStamps(sources, cancelled, clearedThrough) {
    const out = {};
    for (const source of sources) {
        for (const [id, at] of Object.entries(source)) {
            const when = Number(at) || 0;
            if (!(id in out) || when > out[id]) out[id] = when;
        }
    }
    for (const [id, at] of Object.entries(out)) {
        if (cancelled(id, at)) delete out[id];
    }
    const ids = Object.keys(out);
    if (ids.length <= MAX_LISTING_TOMBSTONES) return out;
    ids.sort((a, b) => out[b] - out[a]);
    const byClear = (id) => clearedThrough > 0 && Number(id) <= clearedThrough;
    const cleared = ids.filter(byClear).slice(0, LISTING_RETENTION_MAX);
    const single = ids.filter((id) => !byClear(id)).slice(0, MAX_LISTING_TOMBSTONES);
    const capped = {};
    for (const id of [...cleared, ...single]) capped[id] = out[id];
    return capped;
}

/**
 * Two tombstone records folded into one: the later deletion wins per id, the
 * higher clear watermark stands, and the map is then aged and capped.
 *
 * Unconditional tombstone-wins is safe here in a way it is not for a curated
 * list: listing ids are server-minted, dense and never reused, so there is no
 * "deleted, then re-created under the same id" for a stale tombstone to eat.
 * A tombstone therefore needs no stamp comparison against the log — only an
 * age, so the map does not grow for ever.
 *
 * The one thing that takes a deletion back is the user importing the row
 * (`importListings`). Each import is one stamp in `restored`, `{at, ids}`
 * naming every id it brought in, not only those a tombstone here buried,
 * since a peer's tombstone for one may not have arrived yet. A stamp cancels
 * every tombstone of its ids no newer than it, so a peer still holding an old
 * tombstone cannot bury the import again; a delete made after the import is
 * newer and stands. `restored` is written only when it holds a stamp.
 *
 * @param {*} local - This device's record
 * @param {*} incoming - The downloaded record
 * @param {number} [now] - Clock, injectable for tests
 * @returns {{removed: Object<string, number>, clearedThrough: number}} The union
 */
function mergeListingGraves(local, incoming, now = Date.now()) {
    return foldGraves(agedGraves(gravesOf(local), now), agedGraves(gravesOf(incoming), now));
}

/**
 * The fold a sync PULL applies to the tombstones: {@link mergeListingGraves} with only the incoming side aged.
 *
 * This device's record is aged by its own writes, which go through {@link mergeListingGraves}. Aged here as
 * well, a pull of this device's own uploaded copy came out shorter than the stored record whenever a
 * tombstone had passed {@link TOMBSTONE_MAX_AGE_MS} since the last write. That read as news from the gist
 * and latched the key (and the listing log beside it) behind a reload prompt on every cycle. A tombstone
 * kept here past its age until the next write decides nothing: listing ids are never reused, and its
 * listing has long left every log.
 *
 * @param {*} local - This device's record
 * @param {*} incoming - The record coming down
 * @param {number} [now] - Clock, injectable for tests
 * @returns {{removed: Object<string, number>, clearedThrough: number}} The union
 */
function mergeListingGravesForPull(local, incoming, now = Date.now()) {
    return foldGraves(gravesOf(local), agedGraves(gravesOf(incoming), now));
}

/**
 * A record's parts without the tombstones and restore stamps past {@link TOMBSTONE_MAX_AGE_MS}.
 * @param {{removed: Object<string, number>, restored: Array<{at: number, ids: Array<number>}>,
 *   clearedThrough: number}} parts - As {@link gravesOf} gives them
 * @param {number} now - Clock
 * @returns {{removed: Object<string, number>, restored: Array<{at: number, ids: Array<number>}>,
 *   clearedThrough: number}} The parts still in date
 */
function agedGraves(parts, now) {
    const removed = {};
    for (const [id, at] of Object.entries(parts.removed)) {
        if (!(now - (Number(at) || 0) >= TOMBSTONE_MAX_AGE_MS)) removed[id] = at;
    }
    return {
        removed,
        restored: parts.restored.filter(({ at }) => !(now - at >= TOMBSTONE_MAX_AGE_MS)),
        clearedThrough: parts.clearedThrough,
    };
}

/**
 * Two records' parts folded with no clock; {@link mergeListingGraves} ages them first.
 * @param {ReturnType<typeof gravesOf>} ours - This device's parts
 * @param {ReturnType<typeof gravesOf>} theirs - The other side's parts
 * @returns {{removed: Object<string, number>, clearedThrough: number}} The union
 */
function foldGraves(ours, theirs) {
    const restored = mergeRestoreStamps([ours.restored, theirs.restored]);
    /** id -> the newest restore stamp naming it */
    const restoredAt = new Map();
    for (const { at, ids } of restored) {
        for (const id of ids) {
            if (!(restoredAt.get(String(id)) >= at)) restoredAt.set(String(id), at);
        }
    }
    const clearedThrough = Math.max(ours.clearedThrough, theirs.clearedThrough);
    const removed = newestStamps([ours.removed, theirs.removed], (id, at) => restoredAt.get(id) >= at, clearedThrough);

    const folded = { removed, clearedThrough };
    if (restored.length > 0) folded.restored = restored;
    return folded;
}

/**
 * Drop the listings their tombstones say are gone.
 *
 * Two classes of tombstone, judged apart:
 *
 * - **Deliberate** — an id at or below `clearedThrough`, the watermark a
 *   "Clear History" writes. The user was shown a dialog naming the whole log
 *   and told it cannot be undone, so these are applied whatever their number;
 *   the watermark travels with the record, which is what makes the clear
 *   survive a pull from a peer that still holds every row.
 * - **Suspect** — anything above it, which is single-row deletes and whatever
 *   a peer or a mangled record might assert. A fold must never empty the log at
 *   a stroke on that evidence, so an application that would drop more than half
 *   of what is left — and more than two rows, since a two-row log has no
 *   majority worth protecting — is refused whole, the rows kept and the
 *   tombstones held. They apply again once the log has grown past them.
 *
 * @param {Array<Object>} listings - The log
 * @param {*} record - The tombstone record, as {@link mergeListingGraves} folds it
 * @returns {Array<Object>} The survivors — the same array when nothing went
 */
function applyListingGraves(listings, record) {
    const list = Array.isArray(listings) ? listings : [];
    const { removed, clearedThrough } = gravesOf(record);
    if (Object.keys(removed).length === 0) return list;

    const buried = (listing) => String(listing?.id) in removed;
    const afterClear = list.filter((listing) => !(buried(listing) && Number(listing?.id) <= clearedThrough));
    const kept = afterClear.filter((listing) => !buried(listing));
    const dropped = afterClear.length - kept.length;
    if (dropped === 0) return afterClear.length === list.length ? list : afterClear;

    if (dropped > 2 && dropped * 2 > afterClear.length) {
        console.warn(
            `[EstimatedListingAge] Refusing a fold that would delete ${dropped} of ${afterClear.length} listings ` +
                `at once; keeping every row and holding ${Object.keys(removed).length} tombstone(s) back un-applied.`
        );
        return afterClear.length === list.length ? list : afterClear;
    }
    return kept;
}

/**
 * Trim a sorted anchor array down to ANCHOR_POOL_MAX, thinning the densest
 * neighborhoods first.
 *
 * Repeatedly removes whichever interior point has the smallest combined gap
 * to its neighbors (points[i+1].id - points[i-1].id) — that point is the
 * most redundant one for interpolation, since its neighbors already bracket
 * it tightly. The two endpoints are never evicted: they define the id range
 * the pool can interpolate across at all, and losing either would shrink
 * coverage rather than just density.
 *
 * Module-level and pure, because the sync merge below needs it without an
 * instance — a registered merge is called with two values and nothing else.
 * @param {Array<{id: number, timestamp: number}>} sorted - Anchors sorted by id
 * @returns {Array<{id: number, timestamp: number}>} At most ANCHOR_POOL_MAX anchors, still sorted by id
 */
function evictAnchorsToCapacity(sorted) {
    if (sorted.length <= ANCHOR_POOL_MAX) {
        return sorted;
    }

    const points = [...sorted];
    while (points.length > ANCHOR_POOL_MAX && points.length > 2) {
        let victimIndex = 1;
        let smallestGap = Infinity;
        for (let i = 1; i < points.length - 1; i++) {
            const gap = points[i + 1].id - points[i - 1].id;
            if (gap < smallestGap) {
                smallestGap = gap;
                victimIndex = i;
            }
        }
        points.splice(victimIndex, 1);
    }

    return points;
}

/**
 * Fold two devices' anchor pools together.
 *
 * The pool is the one thing in this module that is neither personal nor
 * derivable: shared id→timestamp calibration points, collected from whatever
 * order books each device happened to look at, and only ever added to. Two
 * devices therefore hold genuinely different pools, and a pull that wrote the
 * key whole threw away every anchor the receiving device had gathered — the
 * age column then re-derived its estimates from a strictly worse pool, which
 * is the same loss the listing log next door is registered to avoid.
 *
 * Deduped by id with the FIRST side standing, matching `addAnchors`: an id
 * already anchored keeps its reading, so folding in a remote pool can only add
 * points to interpolate between, never move an estimate that already had one.
 * Capped afterwards, so a union of two full pools is still a legal pool.
 * @param {Array<{id: number, timestamp: number}>} base - This device's pool
 * @param {Array<{id: number, timestamp: number}>} fresh - The pool coming down
 * @returns {Array<{id: number, timestamp: number}>} The union, sorted by id and capped
 */
function mergeAnchorPools(base, fresh) {
    const byId = new Map();
    for (const anchor of [...(Array.isArray(base) ? base : []), ...(Array.isArray(fresh) ? fresh : [])]) {
        if (!anchor || typeof anchor.id !== 'number' || typeof anchor.timestamp !== 'number') continue;
        if (isNaN(anchor.id) || isNaN(anchor.timestamp)) continue;
        if (byId.has(anchor.id)) continue;
        byId.set(anchor.id, { id: anchor.id, timestamp: anchor.timestamp });
    }
    return evictAnchorsToCapacity([...byId.values()].sort((a, b) => a.id - b.id));
}

/**
 * Whether a known listing is the one an expired My Listings row describes.
 *
 * Enhancement level is compared alongside side/price/quantity because two
 * listings of the same item at different levels (a +0 and a +10 of the same
 * equipment, say) can otherwise collide on all three — without it, marking one
 * expired risks stamping the wrong one, permanently mislabeling a still-active
 * listing and losing track of the one that actually expired. Pure, so the
 * matching rule can be tested without a DOM.
 * @param {Object} listing - A known listing
 * @param {Object} candidate - Fields read off the expired row
 * @param {string|null} candidate.itemHrid
 * @param {number} candidate.enhancementLevel
 * @param {boolean} candidate.isSell
 * @param {number} candidate.price
 * @param {number} candidate.orderQuantity
 * @param {number} candidate.filledQuantity
 * @returns {boolean}
 */
function matchesExpiredRow(listing, candidate) {
    return (
        (!candidate.itemHrid || listing.itemHrid === candidate.itemHrid) &&
        (listing.status === 'active' || listing.status === 'unknown') &&
        (listing.enhancementLevel || 0) === (candidate.enhancementLevel || 0) &&
        listing.isSell === candidate.isSell &&
        listing.price === candidate.price &&
        quantityShownAs(listing.orderQuantity, candidate.orderQuantity, candidate.orderSuffixMultiplier) &&
        quantityShownAs(listing.filledQuantity, candidate.filledQuantity, candidate.filledSuffixMultiplier)
    );
}

/**
 * Whether a known listing is the one behind a beyond-top-20 order-book row.
 *
 * Enhancement level is compared alongside item/price/remaining-quantity/side
 * for the same reason as `matchesExpiredRow`: two of your own listings for the
 * same item at different levels can share a price and a remaining quantity,
 * and without the level check the wrong one's timestamp gets stamped onto the
 * row (or the right one gets reported "~Unknown" because its match was stolen).
 * Pure, so the matching rule can be tested without a DOM.
 * @param {Object} listing - A known listing
 * @param {Object} candidate - Fields read for the row being matched
 * @param {string} candidate.itemHrid
 * @param {number} candidate.enhancementLevel
 * @param {number} candidate.price
 * @param {number} candidate.quantity - Remaining (unfilled) quantity, as the row shows it
 * @param {number} [candidate.quantitySuffixMultiplier] - The abbreviation it was read with: the game cuts sizes
 *   from 100,000 up ("138K" for 138,967)
 * @param {boolean} candidate.isSell
 * @returns {boolean}
 */
function matchesBeyondTopRow(listing, candidate) {
    return (
        listing.itemHrid === candidate.itemHrid &&
        (listing.enhancementLevel || 0) === (candidate.enhancementLevel || 0) &&
        Math.abs(listing.price - candidate.price) < 0.01 &&
        quantityShownAs(
            listing.orderQuantity - listing.filledQuantity,
            candidate.quantity,
            candidate.quantitySuffixMultiplier
        ) &&
        listing.isSell === candidate.isSell
    );
}

/**
 * Which listings the log's retention lets go of, and which it keeps.
 *
 * Listings older than LISTING_RETENTION_MS before the newest one go, then, if
 * more than LISTING_RETENTION_MAX remain, the oldest beyond that cap go too. A
 * listing whose status is 'active' is kept regardless — it is still on the
 * market, still highlighted in the book, still matched by id. What is kept is
 * kept as-is, so estimation over the remaining points is unchanged.
 *
 * Pure: it only says what retention would do. The log's owner moves what it
 * drops into the listing archive before letting go of it (see
 * {@link EstimatedListingAge#_retire}), so a pass that drops a row is never the
 * end of that row.
 * @param {Array<Object>} listings - Sorted by id
 * @returns {{kept: Array<Object>, dropped: Array<Object>}} `kept` is the same array when nothing is
 *   dropped, else a new one sorted by id
 */
function splitListingRetention(listings) {
    if (!Array.isArray(listings) || listings.length === 0) return { kept: listings, dropped: [] };

    let newest = -Infinity;
    for (const listing of listings) {
        const time = listingTime(listing);
        if (time > newest) newest = time;
    }
    const cutoff = newest - LISTING_RETENTION_MS;
    const dropped = [];
    const kept = [];
    for (const listing of listings) {
        if (listing.status === 'active' || listingTime(listing) >= cutoff) kept.push(listing);
        else dropped.push(listing);
    }

    if (kept.length > LISTING_RETENTION_MAX) {
        const active = kept.filter((listing) => listing.status === 'active');
        const rest = kept
            .filter((listing) => listing.status !== 'active')
            .sort((a, b) => listingTime(b) - listingTime(a));
        const room = Math.max(0, LISTING_RETENTION_MAX - active.length);
        dropped.push(...rest.slice(room));
        return { kept: [...active, ...rest.slice(0, room)].sort((a, b) => a.id - b.id), dropped };
    }

    return { kept: dropped.length === 0 ? listings : kept, dropped };
}

/**
 * The personal log with its retention applied; see {@link splitListingRetention}.
 * @param {Array<Object>} listings - Sorted by id
 * @returns {Array<Object>} The same array when nothing is dropped, else a new one sorted by id
 */
function applyListingRetention(listings) {
    return splitListingRetention(listings).kept;
}

/**
 * A listing log with its retention applied, for one side of a sync fold.
 *
 * Only the personal rows are judged, as the owner judges them: entries without
 * an `itemHrid` are anchors (the pre-split shared key still holds some) and are
 * passed through.
 * @param {Array<Object>} log - One side's log
 * @returns {Array<Object>} The same array when nothing is dropped
 */
function retainedSide(log) {
    if (!Array.isArray(log)) return log;
    const personal = log.filter((entry) => entry && entry.itemHrid);
    const kept = applyListingRetention(personal);
    if (kept === personal) return log;
    const keptSet = new Set(kept);
    return log.filter((entry) => !(entry && entry.itemHrid) || keptSet.has(entry));
}

/**
 * Two copies of a listing log folded for sync: the union, with the log's own
 * retention applied to the side that has to shed.
 *
 * The union alone kept every listing either side ever held, so a listing this
 * device had let go of by retention came back with every pull, was pruned again
 * by the next load, and made every merged push look like news. Retention is
 * measured from the newest listing in a log and capped by a constant, so it
 * gives the same answer on every device.
 *
 * **Each side is judged against its own newest listing, not the union's, and a
 * pull judges only the incoming side.** Rows leaving the log now move into the
 * listing archive, and a pure fold cannot write the archive. So a fold must never
 * be what removes a row from this device's stored log: a pull keeps every row
 * this device holds (the owner moves the ones now outside the window into the
 * archive on its next load, before it lets go of them) and drops only what the
 * gist holds that the gist's own newest listing already put outside the window. An
 * upload sheds from both sides, because it builds the gist's copy and leaves this
 * device's stored log alone. The gist still sheds what every device has retired,
 * as before, and a pull of a log the gist has already shed from changes nothing.
 *
 * An upload keeps, of an id both sides hold, the copy that is further along, as a pull does: the gist's log is the
 * evidence the trade ledger is cleaned by, so a higher count any device holds must reach it (`trade-ledger-store.js`).
 * @param {Array<Object>} local - This device's log
 * @param {Array<Object>} incoming - The other side's log
 * @param {{forUpload?: boolean}} [context] - Set when the fold builds an upload
 * @returns {Array<Object>} Merged, sorted by id
 */
function mergeListingLogsForSync(local, incoming, context) {
    if (context?.forUpload === true && Array.isArray(local) && Array.isArray(incoming)) {
        return mergeListingLogsForUpload(local, incoming);
    }
    return mergeListingLogs(local, retainedSide(incoming));
}

/**
 * The fold an UPLOAD applies to the log: what either side's own window keeps, and of two copies of one listing the
 * one further along, a tie settled by content. The same answer whichever side is this device's, so two devices
 * holding different copies cannot trade them through the gist.
 * @param {Array<Object>} local - One side's log
 * @param {Array<Object>} incoming - The other's
 * @returns {Array<Object>} Merged, sorted by id
 */
function mergeListingLogsForUpload(local, incoming) {
    const byId = new Map();
    for (const entry of [...retainedSide(local), ...retainedSide(incoming)]) {
        if (!entry || typeof entry.id !== 'number') continue;
        const other = byId.get(entry.id);
        if (!other) {
            byId.set(entry.id, entry);
            continue;
        }
        const ahead =
            syncProgress(entry) - syncProgress(other) || (JSON.stringify(entry) > JSON.stringify(other) ? 1 : -1);
        const winner = ahead > 0 ? entry : other;
        // As on a pull: the later import stamp stands whichever copy won
        const stamps = [entry.importedAt, other.importedAt].filter(Number.isFinite);
        const importedAt = stamps.length > 0 ? Math.max(...stamps) : winner.importedAt;
        byId.set(entry.id, winner.importedAt === importedAt ? winner : { ...winner, importedAt });
    }
    return [...byId.values()].sort((a, b) => a.id - b.id);
}

/**
 * The fold a sync PULL applies to the log: the incoming side alone is trimmed, this device's log is never.
 *
 * Registered as the log's own `pull`, because the default (`merge`) is turned round by the sync when only
 * this device moved since the last exchange, which made {@link retainedSide} judge THIS device's rows and
 * drop them with no archive write behind it, including rows a failed archive write left in the log on
 * purpose. A pull never removes a local row; the owner moves the ones outside the window on its next load.
 *
 * An id both sides hold keeps the copy that is further along (see {@link heldProgress}), and the incoming copy
 * on a tie, which is what the union always did when the gist had moved. The
 * further-along rule is what keeps this correct in the orientation where only this device moved: its copy
 * is the newer one there, and a plain "incoming wins" would hand it the gist's older status back.
 * @param {Array<Object>} local - This device's log
 * @param {Array<Object>} incoming - The log coming down
 * @returns {Array<Object>} Merged, sorted by id
 */
function mergeListingLogsForPull(local, incoming) {
    if (!Array.isArray(local)) return incoming;
    if (!Array.isArray(incoming)) return local;
    const offered = retainedSide(incoming);
    const heldById = new Map();
    for (const entry of local) {
        if (entry && typeof entry.id === 'number') heldById.set(entry.id, entry);
    }
    const offeredById = new Map();
    const winners = offered.filter((entry) => {
        if (!entry || typeof entry.id !== 'number') return true;
        offeredById.set(entry.id, entry);
        const held = heldById.get(entry.id);
        return !held || syncProgress(held) <= syncProgress(entry);
    });
    // The later import stamp stands whichever copy won: it is what lets a re-imported row outlive an
    // earlier deletion once it is archived
    return mergeListingLogs(local, winners).map((entry) => {
        if (!entry || typeof entry.id !== 'number') return entry;
        const stamps = [heldById.get(entry.id)?.importedAt, offeredById.get(entry.id)?.importedAt].filter(
            Number.isFinite
        );
        if (stamps.length === 0) return entry;
        const importedAt = Math.max(...stamps);
        return entry.importedAt === importedAt ? entry : { ...entry, importedAt };
    });
}

class EstimatedListingAge {
    constructor() {
        this.knownListings = []; // Array of {id, timestamp, createdTimestamp, enhancementLevel, ...} sorted by id
        /** This character's deletion record; see {@link GRAVES_BASE} */
        this.listingGraves = { removed: {}, clearedThrough: 0 };
        this.anchors = []; // Shared {id, timestamp} calibration points, sorted by id
        this.anchorsLoaded = false;
        /** The last read of the pool failed: the seed stands in memory and the read is tried again */
        this._anchorsUnread = false;
        this.estimationPoints = []; // knownListings ∪ anchors, sorted by id
        this.orderBooksCache = {}; // Cache of order book data from WebSocket
        this.currentItemHrid = null; // Track current item from WebSocket
        this.unregisterWebSocket = null;
        this.unregisterObserver = null;
        this.storageKey = LISTINGS_BASE;
        this.anchorsKey = ANCHORS_KEY;
        this.orderBooksCacheKey = 'marketOrderBooksCache';
        this.isInitialized = false;
        this._saveTimer = null;
        this._pendingSave = null;
        this._resolvePendingSave = null;
        this._repaintTimer = null;
        this._offBeforeTeardown = null;
        /** Listings recorded since the last retention pass, for the gate */
        this._recordedSinceRetention = 0;
        /**
         * Bumped when {@link disable} drops the in-memory log. Work that
         * suspended holding that log — a delete or a clear waiting out its
         * re-sync — finds the number moved and stands down rather than writing
         * an emptied log over the arriving character's.
         */
        this._generation = 0;
        /**
         * Bumped by {@link disable} *first thing*, unlike {@link _generation}.
         *
         * The two answer different questions and that is why there are two.
         * `_generation` says "the in-memory log has been dropped", and it is
         * deliberately bumped last, in the `finally`, so the save
         * `disable()` flushes on its way out still counts as the departing
         * character's write. `_teardowns` says "a teardown has begun", which is
         * the question an `initialize()` parked on a storage read has to ask
         * before it resumes: everything it is about to do — repopulating the
         * order-book cache, wiring the WebSocket hook and the two DOM
         * observers — is work `disable()` is in the middle of undoing, and the
         * flush window between the two bumps is long enough to resume inside.
         */
        this._teardowns = 0;
    }

    /**
     * A ticket saying whose listing log the work about to suspend is holding.
     *
     * All three parts are needed. The character id is what the storage key has
     * to be built from — `characterKey()` answers with whoever is current at
     * the moment it is called, and the switch moves that the instant it
     * settles, before `disable()` has had a turn — the generation is what says
     * whether `this.knownListings` is still the log this work was about, and
     * the teardown count is what says whether a `disable()` has started since,
     * which the other two miss for the length of the flush (see
     * {@link _teardowns}).
     * @returns {{generation: number, charId: string, teardowns: number}} Pass to the two checks below
     */
    _owner() {
        return {
            generation: this._generation,
            charId: dataManager.getCurrentCharacterId() || 'default',
            teardowns: this._teardowns,
        };
    }

    /**
     * @param {{generation: number}} owner - From {@link _owner}
     * @returns {boolean} Whether `this.knownListings` is still the log it was taken over
     */
    _ownsMemory(owner) {
        return this._generation === owner.generation;
    }

    /**
     * The strict check: the log is still ours, the character is still ours, and
     * no teardown has begun. Anything about to *register* or *repopulate* asks
     * this one; a write that only has to land under the right key asks
     * {@link _ownsMemory}.
     * @param {{generation: number, charId: string, teardowns: number}} owner - From {@link _owner}
     * @returns {boolean} Whether this work may still touch the module
     */
    _stillOurs(owner) {
        return (
            this._ownsMemory(owner) &&
            this._teardowns === owner.teardowns &&
            (dataManager.getCurrentCharacterId() || 'default') === owner.charId
        );
    }

    /**
     * One character's listing-log key, built from an id the caller captured
     * rather than from whoever happens to be current at the write.
     * @param {{charId: string}} owner - From {@link _owner}
     * @returns {string} The scoped key
     */
    _listingsKey(owner) {
        return `${LISTINGS_BASE}_${owner.charId}`;
    }

    /**
     * @param {{charId: string}} owner - From {@link _owner}
     * @returns {string} The scoped tombstone key beside the log's
     */
    _gravesKey(owner) {
        return `${GRAVES_BASE}_${owner.charId}`;
    }

    /**
     * Remember that these listing ids were deleted, and persist the map.
     *
     * Written as a read-merge-write through the same fold a pull uses, so a
     * second tab's deletions are not lost and the age and cap apply on every
     * write rather than only on a pull.
     * @param {Array<number>} ids - Listing ids just deleted
     * @param {{generation: number, charId: string}} owner - From {@link _owner}
     * @returns {Promise<boolean>} Whether a write landed
     */
    async _recordGraves(ids, owner, { clearAll = false } = {}) {
        if (!ids.length) return false;
        const now = Date.now();
        const fresh = { removed: {}, clearedThrough: 0 };
        for (const id of ids) fresh.removed[String(id)] = now;
        // The watermark is the top of what was cleared, so a peer's later
        // listings — which carry higher ids — are never covered by it
        if (clearAll) fresh.clearedThrough = Math.max(...ids.map((id) => Number(id) || 0));

        const key = this._gravesKey(owner);
        try {
            const probe = await storage.tryGet(key, LISTINGS_STORE);
            if (probe === null) {
                console.warn('[EstimatedListingAge] Deletions not recorded: storage could not be read first');
                return false;
            }
            if (!this._ownsMemory(owner)) return false;
            this.listingGraves = mergeListingGraves(probe.found ? probe.value : null, fresh, now);
            // Folded again as it lands: a deletion a pull or another tab stored since the read above is kept
            return await storage.set(key, this.listingGraves, LISTINGS_STORE, true, {
                fold: (stored, held) => mergeListingGraves(stored, held, now),
            });
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to record listing deletions:', error);
            return false;
        }
    }

    /**
     * Take back the tombstones of listing ids the user has imported: one stamp naming
     * every id, so the fold also cancels a peer's older tombstone for one that has not
     * reached this device yet (see {@link mergeListingGraves}).
     * @param {Array<number>} ids - Listing ids being imported
     * @param {{generation: number, charId: string}} owner - From {@link _owner}
     * @returns {Promise<{at: number, prev: Object}|null>} The stamp's moment and the record as it stood before
     *   it, for {@link _undoRestoreGraves}; null when no write landed. The in-memory map changes only once
     *   the write has, so a failed write leaves the previous one standing
     */
    async _restoreGraves(ids, owner) {
        if (!ids.length) return { at: 0, prev: null };
        const now = Date.now();
        const key = this._gravesKey(owner);
        try {
            const probe = await storage.tryGet(key, LISTINGS_STORE);
            if (probe === null) {
                console.warn('[EstimatedListingAge] Deletions not taken back: storage could not be read first');
                return null;
            }
            if (!this._ownsMemory(owner)) return null;
            const current = mergeListingGraves(probe.found ? probe.value : null, this.listingGraves, now);
            const stamp = { removed: {}, restored: [{ at: now, ids }], clearedThrough: 0 };
            const next = mergeListingGraves(current, stamp, now);
            // Folded again as it lands, like {@link _recordGraves}
            const written = await storage.set(key, next, LISTINGS_STORE, true, {
                fold: (stored, held) => mergeListingGraves(stored, held, now),
            });
            if (!written) return null;
            if (!this._ownsMemory(owner)) return null;
            this.listingGraves = next;
            return { at: now, prev: current };
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to take back listing deletions:', error);
            return null;
        }
    }

    /**
     * Fold one restore stamp back out of a tombstone record, putting back the tombstones it cancelled.
     * @param {*} record - The record carrying the stamp
     * @param {number} at - The stamp's moment
     * @param {*} prev - The record as it stood before the stamp
     * @returns {Object} The record without the stamp
     */
    _withoutRestoreStamp(record, at, prev) {
        const parts = gravesOf(record);
        const withoutStamp = {
            removed: parts.removed,
            restored: parts.restored.filter((stamp) => stamp.at !== at),
            clearedThrough: parts.clearedThrough,
        };
        return mergeListingGraves(withoutStamp, prev);
    }

    /**
     * Undo {@link _restoreGraves}: the stamp leaves memory and the stored record, and the tombstones it
     * cancelled stand again. The stored record is re-read, so a peer's deletions pulled in since survive.
     * @param {{at: number, prev: Object}} taken - What _restoreGraves returned
     * @param {{generation: number, charId: string}} owner - From {@link _owner}
     * @returns {Promise<boolean>} Whether the stored record was put back
     */
    async _undoRestoreGraves(taken, owner) {
        if (!taken?.prev) return true;
        const key = this._gravesKey(owner);
        try {
            if (this._ownsMemory(owner)) {
                this.listingGraves = this._withoutRestoreStamp(this.listingGraves, taken.at, taken.prev);
            }
            const probe = await storage.tryGet(key, LISTINGS_STORE);
            if (probe === null) {
                console.warn('[EstimatedListingAge] Import stamp not withdrawn: storage could not be read first');
                return false;
            }
            const stored = this._withoutRestoreStamp(probe.found ? probe.value : null, taken.at, taken.prev);
            // The stamp is taken off what is stored as the write lands, not off the copy read above
            return await storage.set(key, stored, LISTINGS_STORE, true, {
                fold: (now) => this._withoutRestoreStamp(now, taken.at, taken.prev),
            });
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to withdraw the import stamp:', error);
            return false;
        }
    }

    /**
     * Format timestamp based on user settings
     * @param {number} timestamp - Timestamp in milliseconds
     * @returns {string} Formatted time string
     */
    formatTimestamp(timestamp) {
        // Shared with the My Listings columns, which honour the same format
        return formatListingTimestamp(timestamp);
    }

    /**
     * Initialize the estimated listing age feature
     */
    async initialize() {
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Taken before the first read, because everything below it belongs to
        // the character that is current *now* and a switch tears the feature
        // down while these reads are in flight. Note that the flag above stays
        // set on an early return: `disable()` clears it, and the arriving
        // character's own `initialize()` sets it again — moving the assignment
        // down here instead would let this call's early return race the
        // arriving call and leave the feature dead until a page reload.
        const owner = this._owner();

        // Load historical data from storage
        await this.loadHistoricalData();

        // Before the *first* side effect of the resumed tail, not merely before
        // the three `setup*` calls: `loadOrderBooksCache()` assigns
        // `this.orderBooksCache`, so a tail resuming past this point puts the
        // departing character's books back over the arriving character's — the
        // very cache `disable()`'s `finally` empties on purpose — and the next
        // order-book message persists them.
        if (!this._stillOurs(owner)) return;

        // Load cached order books from storage
        await this.loadOrderBooksCache();

        // And again after it, because a teardown can land inside that read too.
        // From here the tail registers: `setupWebSocketListeners()`,
        // `setupObserver()` and `setupMyListingsObserver()` each refill a
        // *single* `unregister*` field that `disable()` has just nulled, so a
        // resumed tail leaves one live, unremovable WebSocket hook and two live
        // DOM observers per interrupted switch, for the life of the tab.
        if (!this._stillOurs(owner)) return;

        // Load initial listings from dataManager
        this.loadInitialListings();

        // Setup WebSocket listeners to collect your listing IDs
        this.setupWebSocketListeners();

        // A listing save waits out a short debounce; a tab closing inside that
        // window still gets its write. A `pagehide` listener of this module's own runs after the
        // entrypoint has closed storage, so the write would only queue; the teardown hook runs first.
        if (!this._offBeforeTeardown) {
            this._offBeforeTeardown = storage.onBeforeTeardown?.(() => this.flushPendingSave()) ?? null;
        }

        // Display-only features: DOM observers for age columns
        if (showsOrderBookAge()) {
            // Setup DOM observer for order book table
            this.setupObserver();

            // Setup DOM observer for My Listings table (expired detection)
            this.setupMyListingsObserver();
        }
    }

    /**
     * Load initial listings from dataManager (already received via init_character_data)
     */
    loadInitialListings() {
        const listings = dataManager.getMarketListings();
        // The login list, the usual way an order settled while away is first seen: classified like any snapshot
        this.recordListings(this._fromSnapshot(listings.filter((listing) => listing.id && listing.createdTimestamp)));
    }

    /**
     * Load the shared anchor pool, harvesting it out of the legacy shared key.
     *
     * Runs before anything can read the per-character key, because adopting that
     * key deletes the legacy copy — and the legacy copy is where every anchor
     * written before the split still lives. Both characters need those points,
     * so they are lifted out first and only then is the rest adopted.
     * @returns {Promise<void>}
     */
    async loadAnchors() {
        const byId = new Map();
        const add = (entry) => {
            if (!entry || typeof entry.id !== 'number' || typeof entry.timestamp !== 'number') return;
            if (!byId.has(entry.id)) byId.set(entry.id, { id: entry.id, timestamp: entry.timestamp });
        };
        const sorted = () => [...byId.values()].sort((a, b) => a.id - b.id);
        // Points already in the pool (seen while it was unread, or read by another call): a retry keeps them
        const addHeld = () => {
            if (this._anchorsUnread || this.anchorsLoaded) this.anchors.forEach(add);
        };
        const listIn = (probe, key) => {
            if (!probe?.found) return [];
            const value = typeof probe.value === 'string' ? storage.parseJSON(probe.value, key, []) : probe.value;
            return Array.isArray(value) ? value : [];
        };
        try {
            // `tryGet`: a read that could not be made is not an empty pool, and must not be written back as one
            const probe = await storage.tryGet(this.anchorsKey, LISTINGS_STORE);
            const legacyProbe = await storage.tryGet(LISTINGS_BASE, LISTINGS_STORE);

            const stored = listIn(probe, this.anchorsKey);
            stored.forEach(add);
            // The half of the legacy array that was never anybody's listing
            listIn(legacyProbe, LISTINGS_BASE)
                .filter((entry) => entry && !entry.itemHrid)
                .forEach(add);
            addHeld();
            SEED_ANCHORS.forEach(add);
            this.anchors = sorted();

            if (probe === null || legacyProbe === null) {
                console.warn('[EstimatedListingAge] Listing anchors could not be read; nothing is written back');
                this._anchorsUnread = true;
                return;
            }
            this.anchorsLoaded = true;
            this._anchorsUnread = false;
            if (this.anchors.length !== stored.length) {
                await this._persistAnchors(true);
            }
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to load listing anchors:', error);
            addHeld();
            SEED_ANCHORS.forEach(add);
            this.anchors = sorted();
            this._anchorsUnread = true;
        }
    }

    /**
     * Load this character's listing log from IndexedDB
     */
    async loadHistoricalData() {
        // Captured before the first read: every key below is built from it, and
        // a load that settles under a different character folds one character's
        // listings into the other's memory — which the next save then writes
        // under the other's key
        const owner = this._owner();
        try {
            if (!this.anchorsLoaded) {
                await this.loadAnchors();
            }
            if (!this._ownsMemory(owner)) return;

            // A read that could not be made is not an empty log. `readScoped`
            // folds the two together, so the scoped key is checked first with a
            // read that tells them apart; only a trustworthy "absent" goes on to
            // the legacy-adoption path. On failure the in-memory log stands —
            // taking a failed read for an empty one, and then writing it back,
            // is how a whole history used to vanish.
            const probe = await storage.tryGet(this._listingsKey(owner), LISTINGS_STORE);
            if (probe === null) {
                console.warn('[EstimatedListingAge] Listing log could not be read; keeping the in-memory copy');
                this.rebuildEstimationPoints();
                return;
            }
            if (!this._ownsMemory(owner)) return;
            // `readScoped` builds its own key from whoever is current, and its
            // adoption deletes the legacy copy — so it is only reached while
            // this load still speaks for the character it began under
            let stored = probe.value;
            if (!probe.found) {
                if (!this._stillOurs(owner)) return;
                stored = (await readScoped(LISTINGS_BASE, LISTINGS_STORE, [], { migrate: 'adopt' })) || [];
                if (!this._ownsMemory(owner)) return;
                // Adoption deletes the legacy copy; with the pool still unread, its anchor half is kept from here
                if (this._anchorsUnread) {
                    const adopted = Array.isArray(stored) ? stored : [];
                    await this.addAnchors(adopted.filter((entry) => entry && !entry.itemHrid));
                    if (!this._ownsMemory(owner)) return;
                }
            }

            // Deletions, read beside the log: a pull unions the downloaded log
            // into this key, so rows this device deleted are back in `stored`
            // and the tombstones are the only thing that says so.
            const gravesProbe = await storage.tryGet(this._gravesKey(owner), LISTINGS_STORE);
            if (!this._ownsMemory(owner)) return;
            if (gravesProbe !== null) this.listingGraves = mergeListingGraves(gravesProbe.value, null);

            // Load all historical data (no time-based filtering). Entries without
            // an itemHrid are anchors, which now live in their own global key.
            const personalWithGraves = (Array.isArray(stored) ? stored : []).filter((entry) => entry && entry.itemHrid);
            const personal = applyListingGraves(personalWithGraves, this.listingGraves);
            // Stored is the truth, but anything recorded in memory that storage
            // has not seen yet (another tab's write landed in between, or a save
            // is still in flight) is kept rather than dropped on the floor
            const merged = this._mergeListings(personal, this.knownListings);
            // Rows retention lets go of move into the archive first; if that write fails they stay
            const retained = await this._retire(merged, owner);
            if (!this._ownsMemory(owner)) return;
            this.knownListings = retained;

            // An array adopted from before the split still carries its anchor
            // half; drop it now rather than re-filtering it on every read. A log
            // that retention just trimmed is written back for the same reason
            // A shorter `personal` than `stored` also means a resurrected row was
            // just pruned, and the prune has to reach the key or the next pull
            // pushes it back out
            if (personal.length !== stored.length || retained.length !== merged.length) {
                await this.saveHistoricalData({ owner });
            }
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to load historical data:', error);
            // Keep whatever is in memory; an empty array here would be written
            // back over the stored log by the next listing event
        }

        this.rebuildEstimationPoints();
    }

    /**
     * Two listing logs folded into one, by id: the second (the log in memory) stands on a clash unless the first
     * is further along, and listings only the first side knows about are kept. See {@link mergeHeldListings}.
     * @param {Array<Object>} base - Listings, typically as stored
     * @param {Array<Object>} fresh - Listings, typically in memory
     * @returns {Array<Object>} Merged, sorted by id
     */
    _mergeListings(base, fresh) {
        return mergeHeldListings(base, fresh);
    }

    /**
     * Apply the log's retention to a fold of it — by moving, not dropping.
     *
     * The rows retention would drop are written to the listing archive first, and the log lets go of them
     * only once that write has landed. When it does not land (storage refused, or could not be read) the
     * rows stay in the log and the next pass tries again: a failed archive write must cost nothing but a
     * log that stays longer than 90 days.
     *
     * Rows recorded or updated while the archive was being written are in memory and not in `listings`, so
     * they are folded back in (memory winning) before the moved rows are removed; only the very objects that
     * were archived are removed, so a row whose status changed meanwhile stays and moves on the next pass.
     * @param {Array<Object>} listings - The fold of the log, sorted by id
     * @param {{generation: number, charId: string}} owner - From {@link _owner}
     * @returns {Promise<Array<Object>>} The log to keep: `listings` itself when nothing moved
     * @private
     */
    async _retire(listings, owner) {
        const { dropped } = splitListingRetention(listings);
        if (dropped.length === 0) return listings;
        const { ok } = await listingArchive.add(owner.charId, dropped);
        if (!this._ownsMemory(owner)) return listings;
        // A failed move keeps every row, and the rows recorded while it was out with them
        if (!ok) return this._mergeListings(listings, this.knownListings);
        const moved = new Set(dropped);
        // Marking a listing active mutates the row in place, so a row marked while the archive was written is
        // still the object that was archived. It is open again, and retention never lets go of an open row
        return this._mergeListings(listings, this.knownListings).filter(
            (listing) => listing.status === 'active' || !moved.has(listing)
        );
    }

    /**
     * Rebuild the set of points ages are estimated from: this character's own
     * listings, which are exact, over the shared anchors, which are not.
     */
    rebuildEstimationPoints() {
        const byId = new Map();
        for (const anchor of this.anchors) byId.set(anchor.id, anchor);
        for (const listing of this.knownListings) byId.set(listing.id, listing);
        this.estimationPoints = [...byId.values()].sort((a, b) => a.id - b.id);
    }

    /**
     * Grow the shared anchor pool with new {id, timestamp} candidates.
     *
     * Growth-only merge: an id already in the pool keeps its existing timestamp,
     * so re-observing the same id (a status update re-recording a listing, the
     * same order book row on a later refresh) is a no-op rather than a
     * potentially-noisier overwrite. Never removes an id except via capacity
     * eviction, so adding anchors never regresses an estimate that already had
     * a point to work with — it only ever has more to work with.
     * @param {Array<{id: number, timestamp: number}>} entries - Candidate anchor points
     * @returns {Promise<void>}
     */
    async addAnchors(entries) {
        if (!Array.isArray(entries) || entries.length === 0) {
            return;
        }

        if (this._anchorsUnread) {
            await this.loadAnchors();
            this.rebuildEstimationPoints();
        }

        const byId = new Map();
        for (const anchor of this.anchors) byId.set(anchor.id, anchor);

        let grew = false;
        for (const entry of entries) {
            if (!entry || typeof entry.id !== 'number' || typeof entry.timestamp !== 'number') continue;
            if (isNaN(entry.id) || isNaN(entry.timestamp)) continue;
            if (byId.has(entry.id)) continue;
            byId.set(entry.id, { id: entry.id, timestamp: entry.timestamp });
            grew = true;
        }

        if (!grew) {
            return;
        }

        this.anchors = this._evictToCapacity([...byId.values()].sort((a, b) => a.id - b.id));
        this.rebuildEstimationPoints();
        await this._persistAnchors();
    }

    /**
     * Trim a sorted anchor array down to ANCHOR_POOL_MAX — see
     * {@link evictAnchorsToCapacity}, which the sync merge shares.
     * @param {Array<{id: number, timestamp: number}>} sorted - Anchors sorted by id
     * @returns {Array<{id: number, timestamp: number}>} At most ANCHOR_POOL_MAX anchors, still sorted by id
     */
    _evictToCapacity(sorted) {
        return evictAnchorsToCapacity(sorted);
    }

    /**
     * Persist the anchor pool.
     *
     * Debounced (no `immediate` flag) like the rest of storage — growth events
     * (a new listing, an order book response) can arrive in bursts and do not
     * each need a separate IndexedDB write.
     *
     * The pool is one key every tab and every device adds to, so the write
     * folds into what is stored when it lands ({@link mergeAnchorPools}, this
     * pool first so its timestamps stand), inside the write's own transaction.
     * Written whole, the next order book seen here threw away the anchors a
     * sync pull had just merged in and the ones another tab had saved. What
     * the fold finds comes into memory too, for the estimates.
     * @returns {Promise<void>}
     */
    async _persistAnchors(immediate = false) {
        try {
            await storage.setJSON(this.anchorsKey, this.anchors, LISTINGS_STORE, immediate, {
                fold: (held, value) => {
                    // A pool saved as text is parsed as the load parses it, not replaced
                    const stored = typeof held === 'string' ? storage.parseJSON(held, this.anchorsKey, null) : held;
                    if (!Array.isArray(stored) || !Array.isArray(value)) return value;
                    const merged = mergeAnchorPools(value, stored);
                    this._adoptAnchors(merged);
                    return merged;
                },
            });
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to save listing anchors:', error);
        }
    }

    /**
     * Take anchors a write found stored into the pool in hand.
     * @param {Array<{id: number, timestamp: number}>} stored - The pool as written
     * @returns {void}
     */
    _adoptAnchors(stored) {
        if (!this.anchorsLoaded && !this._anchorsUnread) return;
        const held = new Set(this.anchors.map((anchor) => anchor.id));
        if (!stored.some((anchor) => !held.has(anchor.id))) return;
        this.anchors = mergeAnchorPools(this.anchors, stored);
        this.rebuildEstimationPoints();
    }

    /**
     * Read back what a sync pull stored: the anchors, and the listing log with its deletions. Every write here
     * folds what is stored, so the pulled copies are safe meanwhile; this brings memory and the age columns up to
     * them.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     * @private
     */
    async _adoptPulled(written) {
        const keys = written?.[LISTINGS_STORE] || [];
        const owner = this._owner();
        if (keys.includes(this.anchorsKey)) {
            const probe = await storage.tryGet(this.anchorsKey, LISTINGS_STORE);
            const value = probe?.found ? probe.value : null;
            const pool = typeof value === 'string' ? storage.parseJSON(value, this.anchorsKey, null) : value;
            if (Array.isArray(pool)) this._adoptAnchors(pool);
        }
        if (!keys.includes(this._listingsKey(owner)) && !keys.includes(this._gravesKey(owner))) return;
        if (!this.isInitialized || !this._stillOurs(owner)) return;
        await this.loadHistoricalData();
        if (this._stillOurs(owner)) this._scheduleOrderBookRepaint();
    }

    /**
     * This character's stored listing log, migrated and split.
     *
     * The one reader-side entry point, so nothing else has to know the key, the
     * store, or that a legacy shared array ever existed.
     * @returns {Promise<Array>} Copies of the stored listings, sorted by id
     */
    async personalListings() {
        await this.loadHistoricalData();
        return this.knownListings.map((listing) => ({ ...listing }));
    }

    /**
     * Every listing of this character — the 90-day log and the archive behind it — one row per id.
     *
     * For the readers that exist to show or export history (the Market History table, its totals and CSV,
     * the import's duplicate check). Estimation and everything about the live book keeps reading
     * {@link personalListings}, the log alone: an archived listing is months old and says nothing about
     * where ids are now. The log's copy of an id wins, since it is the one still being updated.
     * @returns {Promise<Array>} Copies, sorted by id
     */
    async allPersonalListings() {
        return (await this.allPersonalListingsDetailed()).listings;
    }

    /**
     * {@link allPersonalListings}, saying whether the archive could be read.
     *
     * A failed archive read is not an empty archive: the viewer says so beside the log's rows, and the export
     * and the Clear History count do not silently leave the archive out.
     * @returns {Promise<{listings: Array, archiveReadable: boolean}>} `listings` is empty when a character
     *   switch landed while the log and archive were being read, rather than a mix of two characters
     */
    async allPersonalListingsDetailed() {
        const owner = this._owner();
        const log = await this.personalListings();
        if (!this._ownsMemory(owner)) return { listings: [], archiveReadable: true };
        const archived = await listingArchive.read(owner.charId);
        if (!this._ownsMemory(owner)) return { listings: [], archiveReadable: true };
        const byId = new Map((archived || []).map((listing) => [listing.id, listing]));
        for (const listing of log) byId.set(listing.id, listing);
        return { listings: [...byId.values()].sort((a, b) => a.id - b.id), archiveReadable: archived !== null };
    }

    /**
     * The top of one side of an item's cached order book.
     *
     * The reader-side counterpart to {@link _cacheOrderBook}, so nothing else
     * has to know that the cache stores `{data, lastUpdated}` around a payload
     * whose `orderBooks` may be a sparse array or an object keyed by level.
     *
     * The cache holds the *latest* book per item, up to a week old — not a
     * history — so a price this answers with is current, whatever the age of
     * whatever it is being compared against. Callers reconstructing a past
     * offset from it are producing an approximation and should say so.
     * @param {string} itemHrid - Item to look up
     * @param {number} [enhancementLevel=0] - Which level's book
     * @param {boolean} [isSell=true] - True for the top ask, false for the top bid
     * @param {number} [excludeListingId] - A listing to skip, for a caller measuring that listing
     * @returns {number|null} Best price on that side, or null when the cache has no book
     */
    cachedTopOfBook(itemHrid, enhancementLevel = 0, isSell = true, excludeListingId) {
        const entry = this.orderBooksCache?.[itemHrid];
        if (!entry) return null;
        const orderBooks = (entry.data || entry)?.orderBooks;
        if (!orderBooks) return null;

        const book = Array.isArray(orderBooks) ? orderBooks[enhancementLevel] : orderBooks[String(enhancementLevel)];
        const rows = isSell ? book?.asks : book?.bids;
        const top =
            excludeListingId === undefined ? rows?.[0] : rows?.find((row) => row?.listingId !== excludeListingId);
        const price = top?.price;
        return typeof price === 'number' && price > 0 ? price : null;
    }

    /**
     * One whole side of an item's cached order book.
     *
     * {@link cachedTopOfBook} answers the head of the side; this answers the
     * ladder, for a caller valuing more than one unit against it (see
     * `utils/order-book.js`'s `walkForQuantity` / `walkForBudget`).
     *
     * The rows are the game's own, so they arrive best-first, and a persisted
     * book carries only its top {@link ORDER_BOOK_PERSISTED_ROWS} rows — a walk
     * running off the end has genuinely not been told what lies past it.
     *
     * @param {string} itemHrid - Item to look up
     * @param {number} [enhancementLevel=0] - Which level's book
     * @param {boolean} [isSell=true] - True for the asks, false for the bids
     * @returns {{listings: Array<Object>, lastUpdated: number}|null} The side and when it
     *   was read, or null when the cache has no book for that item and level
     */
    cachedBookSide(itemHrid, enhancementLevel = 0, isSell = true) {
        const entry = this.orderBooksCache?.[itemHrid];
        if (!entry) return null;
        const orderBooks = (entry.data || entry)?.orderBooks;
        if (!orderBooks) return null;

        const book = Array.isArray(orderBooks) ? orderBooks[enhancementLevel] : orderBooks[String(enhancementLevel)];
        const listings = isSell ? book?.asks : book?.bids;
        if (!Array.isArray(listings) || listings.length === 0) return null;
        return { listings, lastUpdated: entry.lastUpdated ?? 0 };
    }

    /**
     * Load cached order books from IndexedDB
     */
    async loadOrderBooksCache() {
        // Guarded like `loadHistoricalData()`, and for the same reason: the
        // assignment below is a *repopulation* of memory that `disable()`
        // empties on purpose, so a read that settles after a teardown must drop
        // what it read rather than install it. Without this the cache is the
        // one piece of per-character memory a switch could not clear.
        const owner = this._owner();
        try {
            const stored = await storage.getJSON(this.orderBooksCacheKey, 'marketListings', {});
            if (!this._stillOurs(owner)) return;
            // Older blobs hold whole books; they load the same, and are trimmed
            // on the next write
            this.orderBooksCache = this._pruneOrderBooksCache(stored || {});
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to load order books cache:', error);
            if (!this._stillOurs(owner)) return;
            this.orderBooksCache = {};
        }
    }

    /**
     * Save the listing log to IndexedDB.
     *
     * Read-merge-write, serialized: what is stored is re-read and folded under
     * the in-memory log before the write, so a second tab's listings, an import
     * the viewer wrote straight to storage, or records this tab never loaded are
     * carried forward rather than overwritten. When the pre-write read cannot be
     * made the write is skipped outright — the log in memory is kept and the
     * next save retries — because a blind overwrite from a possibly-empty copy
     * is exactly the accident this exists to prevent.
     *
     * @param {Object} [options]
     * @param {boolean} [options.overwrite=false] - Write the in-memory log as-is.
     *   For a clear, whose whole point is that the stored copy loses entries.
     * @param {number|null} [options.remove=null] - Write the in-memory log over the stored one less this
     *   listing. Rows only storage holds stay: the re-sync before a deletion can fail, and another tab or a
     *   pull can store rows after it.
     * @param {{generation: number, charId: string}} [options.owner] - From
     *   {@link _owner}, taken when the operation this save belongs to began.
     *   The key is built from it, so the write is always correctly filed; and
     *   the save stands down when the in-memory log has since been dropped for
     *   another character's, which is what stopped a delete or a clear from
     *   emptying the wrong character's log.
     * @param {() => Promise<void>} [options.onFail] - Run inside this save's own chain step when the
     *   write does not land, so it finishes before any save queued behind this one starts
     * @returns {Promise<boolean>} Whether a write landed
     */
    async saveHistoricalData({ overwrite = false, remove = null, owner = this._owner(), onFail = null } = {}) {
        const attempt = async () => {
            // The log in memory is no longer the one this save was about: a
            // switch has landed and `disable()` has emptied it. Writing it now
            // would put an empty (or the wrong character's) log under a key,
            // and for an `overwrite` save that is a full replacement.
            if (!this._ownsMemory(owner)) return false;
            const writeKey = this._listingsKey(owner);
            // Ids this save takes out of the stored log on purpose, which the fold below must not put back
            const gone = new Set(remove === null ? [] : [remove]);
            try {
                if (!overwrite && remove === null) {
                    const probe = await storage.tryGet(writeKey, LISTINGS_STORE);
                    if (probe === null) {
                        console.warn('[EstimatedListingAge] Listing log not saved: storage could not be read first');
                        return false;
                    }
                    const stored = probe.found && Array.isArray(probe.value) ? probe.value : [];
                    // The tombstones this fold applies are the stored ones as well as this tab's own: a sync
                    // pull stores a peer's deletions under a running page, and a fold that only knew the map
                    // read at load would put a row they bury straight back. A map that cannot be read leaves
                    // this tab's own standing.
                    const gravesProbe = await storage.tryGet(this._gravesKey(owner), LISTINGS_STORE);
                    if (!this._ownsMemory(owner)) return false;
                    if (gravesProbe?.found) {
                        this.listingGraves = mergeListingGraves(gravesProbe.value, this.listingGraves);
                    }
                    // Tombstones applied to the stored side too, or a row deleted
                    // in this session would be folded straight back off disk
                    const personal = applyListingGraves(
                        stored.filter((entry) => entry && entry.itemHrid),
                        this.listingGraves
                    );
                    // Retention again over the fold, or rows the log had already
                    // let go of would come back from storage on every save. Rows it
                    // drops are moved into the archive before the write below. The
                    // tombstones again too: memory can hold a row another tab or a
                    // pull deleted, and the write below is memory
                    // The tombstones are applied once more to what the move hands back: it folds memory back in
                    // (rows recorded while the archive was written), and memory is exactly where a buried row sits
                    const merged = applyListingGraves(
                        await this._retire(
                            applyListingGraves(this._mergeListings(personal, this.knownListings), this.listingGraves),
                            owner
                        ),
                        this.listingGraves
                    );
                    if (!this._ownsMemory(owner)) return false;
                    // By row, not length: a fold can bury one held row and add one stored row, or take a stored
                    // copy that is further along than the one held
                    const held = new Set(this.knownListings);
                    if (merged.length !== this.knownListings.length || merged.some((listing) => !held.has(listing))) {
                        this.knownListings = merged;
                        this.rebuildEstimationPoints();
                    }
                    const kept = new Set(merged.map((listing) => listing.id));
                    for (const entry of stored) if (entry && !kept.has(entry.id)) gone.add(entry.id);
                }
                if (overwrite || remove !== null) {
                    // Memory is what is written, and it can hold rows that are deleted: by another tab since this
                    // one read them, or put back by a save that read the log before this deletion was recorded
                    const standing = applyListingGraves(this.knownListings, this.listingGraves);
                    if (standing !== this.knownListings) {
                        this.knownListings = standing;
                        this.rebuildEstimationPoints();
                    }
                }
                if (overwrite) return await storage.set(writeKey, this.knownListings, LISTINGS_STORE, true);
                // Folded as it lands, inside the write's own transaction: the read above is several storage
                // hops old by now, and a row another tab or a pull stored since is on disk and nowhere else here
                const graves = this.listingGraves;
                return await storage.set(writeKey, this.knownListings, LISTINGS_STORE, true, {
                    fold: (now, held) =>
                        Array.isArray(now)
                            ? this._mergeListings(
                                  applyListingGraves(
                                      now.filter((entry) => entry && entry.itemHrid && !gone.has(entry.id)),
                                      graves
                                  ),
                                  held
                              )
                            : held,
                });
            } catch (error) {
                console.error('[EstimatedListingAge] Failed to save historical data:', error);
                return false;
            }
        };
        const run = async () => {
            const landed = await attempt();
            if (landed !== true && onFail) {
                try {
                    await onFail();
                } catch (error) {
                    console.error('[EstimatedListingAge] Failed save cleanup failed:', error);
                }
            }
            return landed;
        };
        // One save at a time, in order: two interleaved read-merge-writes could
        // each miss the other's entries
        this._saveChain = (this._saveChain || Promise.resolve()).then(run, run);
        return this._saveChain;
    }

    /**
     * Delete a listing and persist. This module is the single writer for the shared
     * storage key — writing the key from a divergent copy resurrects deleted entries.
     * Re-syncs from storage first so a stale in-memory copy can't clobber other rows.
     * @param {number} listingId - Listing ID to delete
     * @returns {Promise<boolean>} False when the deletion could not be recorded permanently (nothing was
     *   deleted then); true otherwise, including when a character switch made this a no-op
     */
    async deleteListing(listingId) {
        // The re-sync is several storage hops, and the write that follows is of
        // the whole log: a switch landing in between left the delete holding
        // the arriving character's log (or the empty one `disable()` leaves) and
        // writing it under their key, wiping their whole listing history
        const owner = this._owner();
        await this.loadHistoricalData();
        if (!this._ownsMemory(owner)) return true;
        const logged = this.knownListings.filter((l) => l.id === listingId);
        // First, and whether or not this device's archive holds the row: the permanent record is what keeps
        // a peer's archived copy, or a stale log row this device retires later, from coming back. A failure
        // changes nothing else, so the caller can say so and leave the row where it is
        if (!(await listingArchive.remove(owner.charId, [listingId], logged))) {
            console.error('[EstimatedListingAge] The deletion could not be recorded in the archive');
            return false;
        }
        if (!this._ownsMemory(owner)) return true;
        this.knownListings = this.knownListings.filter((l) => l.id !== listingId);
        this.rebuildEstimationPoints();
        // Before the write, so a pull landing between the two still finds the
        // tombstone rather than only the shortened log
        await this._recordGraves([listingId], owner);
        if (!this._ownsMemory(owner)) return true;
        await this.saveHistoricalData({ remove: listingId, owner });
        return true;
    }

    /**
     * Fold imported listings into this character's history and persist.
     *
     * Through the owner rather than a direct write, so the import lands in the
     * in-memory log as well as in storage — an import written around it used
     * to be overwritten by the next listing event's save.
     * @param {Array<Object>} listings - Full listing records, as the log stores them
     * @returns {Promise<boolean>} Whether the rows were taken in and written. False adds nothing when their
     *   tombstones could not be taken back, since the next save or load would bury them again
     */
    async importListings(listings) {
        return (await this.importListingsDetailed(listings)).ok;
    }

    /**
     * {@link importListings}, saying where the rows went.
     *
     * The log keeps the last 90 days, so rows past its retention go straight to the archive instead of into
     * a log that would only move them there on its next pass (and would, before the archive existed, have
     * dropped them). Rows retention would move out of the log anyway go with them.
     *
     * Nothing is added anywhere unless the archive write landed: a failure puts the tombstones back and
     * leaves the log as it was. A failure of the log's own write after that rolls the log rows back; rows
     * the archive had already taken stay there, and importing the file again counts them as duplicates.
     * @param {Array<Object>} listings - Full listing records, as the log stores them
     * @returns {Promise<{ok: boolean, toLog: number, toArchive: number}>} `toLog` imported rows now in the
     *   log, `toArchive` imported rows that were new to the archive
     */
    async importListingsDetailed(listings) {
        const owner = this._owner();
        const ids = (Array.isArray(listings) ? listings : [])
            .map((listing) => listing?.id)
            .filter((id) => typeof id === 'number');
        const importedIds = new Set(ids);
        // On the save chain, and the rows into memory only once their tombstones are taken back: a save
        // already holding the old tombstones would otherwise strip the imported rows from memory
        let taken = null;
        let before = null;
        let toLog = 0;
        let toArchive = 0;
        const run = async () => {
            if (!this._ownsMemory(owner)) return false;
            taken = await this._restoreGraves(ids, owner);
            if (!taken) return false;
            if (!this._ownsMemory(owner)) return false;
            before = this.knownListings;
            // Stamped, so the archive can tell these rows from stale copies of something deleted or cleared
            // before the import when it retires them months from now
            const stampOf = await listingArchive.importStamps(owner.charId);
            if (!stampOf) {
                await this._undoRestoreGraves(taken, owner);
                return false;
            }
            if (!this._ownsMemory(owner)) return false;
            const stamped = (Array.isArray(listings) ? listings : []).map((listing) =>
                listing && typeof listing === 'object' ? { ...listing, importedAt: stampOf(listing.id) } : listing
            );
            const merged = this._mergeListings(this.knownListings, stamped);
            const { kept, dropped } = splitListingRetention(merged);
            if (dropped.length > 0) {
                const fromLog = dropped.filter((listing) => !importedIds.has(listing.id));
                const fromFile = dropped.filter((listing) => importedIds.has(listing.id));
                const moved = await listingArchive.add(owner.charId, fromLog);
                const imported = moved.ok
                    ? await listingArchive.add(owner.charId, fromFile, { importedAt: serverNow() })
                    : moved;
                if (!imported.ok) {
                    await this._undoRestoreGraves(taken, owner);
                    return false;
                }
                toArchive = imported.added;
            }
            if (!this._ownsMemory(owner)) return false;
            const gone = new Set(dropped);
            this.knownListings = mergeListingLogs(merged, this.knownListings).filter((listing) => !gone.has(listing));
            toLog = kept.filter((listing) => importedIds.has(listing.id)).length;
            this.rebuildEstimationPoints();
            return true;
        };
        this._saveChain = (this._saveChain || Promise.resolve()).then(run, run);
        if (!(await this._saveChain)) return { ok: false, toLog: 0, toArchive };
        // The rollback runs inside the write's own chain step (`onFail`), not as a step queued after it: a
        // save a listing event queued while the write was out would otherwise run first and persist the
        // imported rows from memory before they were taken back
        const rollBack = async () => {
            if (this._ownsMemory(owner)) {
                const prior = new Map(before.map((listing) => [listing?.id, listing]));
                const rows = new Map();
                for (const listing of this.knownListings) {
                    if (!importedIds.has(listing?.id)) rows.set(listing?.id, listing);
                }
                for (const [id, listing] of prior) {
                    if (importedIds.has(id) || !rows.has(id)) rows.set(id, listing);
                }
                this.knownListings = [...rows.values()].sort((a, b) => a.id - b.id);
                this.rebuildEstimationPoints();
            }
            await this._undoRestoreGraves(taken, owner);
        };
        const written = (await this.saveHistoricalData({ owner, onFail: rollBack })) === true;
        // `toArchive` stays on a failure: rows the archive took before the log write failed are archived, and the
        // caller says so rather than reporting a flat failure
        return written ? { ok: true, toLog, toArchive } : { ok: false, toLog: 0, toArchive };
    }

    /**
     * Empty this character's listing log, in memory and in storage.
     *
     * The one write that is meant to lose entries, so it bypasses the
     * merge-on-write that every other save goes through.
     * @returns {Promise<boolean>} False when the archive could not be emptied
     */
    async clearPersonalListings() {
        const owner = this._owner();
        const logged = this.knownListings;
        const ids = logged.map((listing) => listing.id).filter((id) => typeof id === 'number');
        this.knownListings = [];
        this.rebuildEstimationPoints();
        // The dialog calls this permanent, so it has to outlive a pull: without
        // a tombstone per row the log's union fold takes every one of them back
        // from the first peer that still holds them
        await this._recordGraves(ids, owner, { clearAll: true });
        // The archive behind the log goes too, by the captured character: a switch landing in between
        // must not empty the arriving one's, and must not leave this one's behind either
        const archiveCleared = await listingArchive.clear(owner.charId, logged);
        if (!this._ownsMemory(owner)) return archiveCleared;
        await this.saveHistoricalData({ overwrite: true, owner });
        return archiveCleared;
    }

    /**
     * Mark listings as active based on the current active listing IDs and persist
     * (single writer for the shared storage key). Re-syncs from storage first.
     * @param {Set<number>} activeListingIds - IDs of currently active listings
     */
    async markActiveListings(activeListingIds) {
        const owner = this._owner();
        await this.loadHistoricalData();
        // The ids are one character's "my listings"; marking them against
        // another character's log makes their listings look active
        if (!this._ownsMemory(owner)) return;
        let changed = false;
        for (const listing of this.knownListings) {
            if (activeListingIds.has(listing.id) && (!listing.status || listing.status === 'unknown')) {
                listing.status = 'active';
                changed = true;
            }
        }
        if (changed) {
            await this.saveHistoricalData({ owner });
        }
    }

    /**
     * Save order books cache to IndexedDB
     */
    async saveOrderBooksCache() {
        try {
            await storage.setJSON(this.orderBooksCacheKey, this._orderBooksForStorage(), 'marketListings');
        } catch (error) {
            console.error('[EstimatedListingAge] Failed to save order books cache:', error);
        }
    }

    /**
     * The cache with what has aged out or overflowed dropped.
     *
     * Age first, then count: the books seen least recently go, so what stays
     * is what the My Listings table is most likely to look up.
     * @param {Object} cache - itemHrid → { data, lastUpdated }
     * @param {number} [now=Date.now()] - The moment to age against
     * @returns {Object} A new object, bounded
     */
    _pruneOrderBooksCache(cache, now = Date.now()) {
        const cutoff = now - ORDER_BOOK_CACHE_MAX_AGE_MS;
        const kept = Object.entries(cache || {}).filter(
            ([, entry]) => entry && typeof entry === 'object' && entry.lastUpdated && entry.lastUpdated >= cutoff
        );
        if (kept.length > ORDER_BOOK_CACHE_MAX_ITEMS) {
            kept.sort((a, b) => b[1].lastUpdated - a[1].lastUpdated);
            kept.length = ORDER_BOOK_CACHE_MAX_ITEMS;
        }
        return Object.fromEntries(kept);
    }

    /**
     * Stash one item's order book and keep the cache within bounds.
     * @param {string} itemHrid - Item the book is for
     * @param {Object} orderBooksData - The marketItemOrderBooks payload
     */
    _cacheOrderBook(itemHrid, orderBooksData) {
        this.orderBooksCache[itemHrid] = {
            data: orderBooksData,
            lastUpdated: Date.now(),
        };
        // Only a cache that has outgrown its bound is walked; the age cut
        // rides along with the count cut
        if (Object.keys(this.orderBooksCache).length > ORDER_BOOK_CACHE_MAX_ITEMS) {
            this.orderBooksCache = this._pruneOrderBooksCache(this.orderBooksCache);
        }
    }

    /**
     * The cache as it is written out: every item the in-memory cache holds,
     * each side of each level cut to its top rows. Same shape as the cache,
     * so an older blob and a newer one load the same way.
     * @returns {Object} itemHrid → { data, lastUpdated }
     */
    _orderBooksForStorage() {
        const trimSide = (rows) => (Array.isArray(rows) ? rows.slice(0, ORDER_BOOK_PERSISTED_ROWS) : rows);
        const trimBook = (book) => {
            if (!book || typeof book !== 'object') return book;
            const trimmed = { ...book };
            if ('asks' in book) trimmed.asks = trimSide(book.asks);
            if ('bids' in book) trimmed.bids = trimSide(book.bids);
            return trimmed;
        };
        const trimLevels = (orderBooks) => {
            if (Array.isArray(orderBooks)) return orderBooks.map(trimBook);
            if (orderBooks && typeof orderBooks === 'object') {
                return Object.fromEntries(Object.entries(orderBooks).map(([level, book]) => [level, trimBook(book)]));
            }
            return orderBooks;
        };

        const out = {};
        for (const [itemHrid, entry] of Object.entries(this._pruneOrderBooksCache(this.orderBooksCache))) {
            // Support both old format (direct data) and new format ({data, lastUpdated})
            const data = entry.data || entry;
            out[itemHrid] = {
                lastUpdated: entry.lastUpdated,
                data: data && typeof data === 'object' ? { ...data, orderBooks: trimLevels(data.orderBooks) } : data,
            };
        }
        return out;
    }

    /**
     * A listing carrying our own status stamp, as a copy.
     *
     * The payload objects the data manager hands out are the same objects it
     * stores in `characterData.myMarketListings` and re-emits on every later
     * market message. Stamping one is therefore permanent: a listing marked
     * 'unknown' here, later promoted to 'active' by the My Listings table, was
     * re-stamped 'unknown' by the next unrelated market message, because the
     * stamp outranks the tracked status in `recordListings`. That took the
     * listing out of the retention exemption, out of expiry matching, and out
     * of the Market History display. So the stamp goes on a shallow copy and
     * the payload is left exactly as it arrived.
     *
     * @param {Object} listing - Wire listing (not modified)
     * @param {string} status - unknown / active / filled / canceled / expired
     * @param {Object} [overrides] - Further fields, for the copy only
     * @returns {Object} A copy carrying the stamp
     */
    _stamped(listing, status, overrides = {}) {
        return { ...listing, ...overrides, _toolashaStatus: status };
    }

    /**
     * What the game's status HRID says happened to a listing, as a stamped copy.
     * @param {Object} listing - Wire listing from `endMarketListings` (not modified)
     * @returns {Object} A copy carrying `_toolashaStatus`
     */
    _classify(listing) {
        if (listing.status === ACTIVE_LISTING_STATUS) {
            // New listing being created - mark as unknown (history viewer will set to active)
            return this._stamped(listing, 'unknown');
        }
        if (listing.status === '/market_listing_status/cancelled') {
            if (listing.filledQuantity > 0) {
                // Partially filled before cancel (e.g. Missing Materials split) - recorded as
                // filled for the amount received. The narrowed order quantity goes on the copy
                // only; the payload keeps the quantity the player actually ordered
                return this._stamped(listing, 'filled', { orderQuantity: listing.filledQuantity });
            }
            // User canceled the listing with nothing filled
            return this._stamped(listing, 'canceled');
        }
        if (listing.status === '/market_listing_status/filled') {
            return this._stamped(listing, 'filled');
        }
        if (listing.status === '/market_listing_status/expired') {
            return this._stamped(listing, 'expired');
        }
        // Unknown status - fallback to old logic
        return this._stamped(listing, listing.filledQuantity >= listing.orderQuantity ? 'filled' : 'canceled');
    }

    /**
     * A full "my listings" snapshot, ready to record. The snapshot holds every listing still on the player's list,
     * and that includes ones that filled, were cancelled or expired while nobody was watching and wait to be
     * collected. Those carry their outcome in the game's status, so they are classified like an ending listing;
     * an open one is passed as is and keeps the status already tracked.
     * @param {Array<Object>} listings - The snapshot's listings (not modified)
     * @returns {Array<Object>} Listings for `recordListings`
     */
    _fromSnapshot(listings) {
        // Only the endings the game is known to send: a status it adds later passes untouched rather than reading
        // an open listing as ended
        return listings.map((listing) =>
            ENDED_LISTING_STATUSES.has(listing?.status) ? this._classify(listing) : listing
        );
    }

    /**
     * Setup WebSocket listeners to collect your listing IDs and order book data
     */
    setupWebSocketListeners() {
        // Handle initial character data
        const initHandler = (data) => {
            if (data.myMarketListings) {
                this.recordListings(this._fromSnapshot(data.myMarketListings));
                // Reconcile: any previously-active listing absent from this snapshot is no longer active
                this._reconcileActiveListings(data.myMarketListings);
            }
        };

        // Handle listing updates
        const updateHandler = (data) => {
            // Handle newly created listings (user just placed an order)
            if (data.newMarketListings) {
                // New listings start as 'unknown' (the history viewer marks them
                // 'active'). Stamped onto copies, never the payload — see `_stamped`
                this.recordListings(data.newMarketListings.map((listing) => this._stamped(listing, 'unknown')));
            }

            // Update all active listings (if provided)
            if (data.myMarketListings) {
                // Open listings keep their tracked status (the history viewer marks them active); settled ones
                // waiting to be collected take the game's
                this.recordListings(this._fromSnapshot(data.myMarketListings));
                // Reconcile: any previously-active listing absent from this snapshot is no longer active
                this._reconcileActiveListings(data.myMarketListings);
            }

            // Handle endMarketListings (confusing name - contains both new AND ending listings)
            if (data.endMarketListings) {
                this.recordListings(data.endMarketListings.map((listing) => this._classify(listing)));
            }
        };

        // Handle order book updates (contains listing IDs for ALL listings)
        const orderBookHandler = (data) => {
            if (data.marketItemOrderBooks) {
                const itemHrid = data.marketItemOrderBooks.itemHrid;
                const orderBooks = data.marketItemOrderBooks.orderBooks;

                // IMPORTANT: Populate createdTimestamp on all listings (for queue length estimator)
                // RWI does this in their saveOrderBooks function
                //
                // Growth: a listing that already carries a createdTimestamp we did not just
                // write ourselves is a real, observed id↔time pair for someone else's
                // listing — free calibration data this handler already sees on every order
                // book response, with no new listener required.
                const observedAnchors = [];
                const captureRealTimestamp = (listing) => {
                    if (!listing.createdTimestamp || !listing.listingId) {
                        return;
                    }
                    const ts =
                        typeof listing.createdTimestamp === 'number'
                            ? listing.createdTimestamp
                            : new Date(listing.createdTimestamp).getTime();
                    if (!isNaN(ts)) {
                        observedAnchors.push({ id: listing.listingId, timestamp: ts });
                    }
                };

                if (orderBooks) {
                    // Handle both array and object format
                    const orderBooksArray = Array.isArray(orderBooks) ? orderBooks : Object.values(orderBooks);

                    for (const orderBook of orderBooksArray) {
                        if (!orderBook) continue;

                        // Process asks
                        if (orderBook.asks) {
                            for (const listing of orderBook.asks) {
                                if (!listing.createdTimestamp && listing.listingId) {
                                    const estimatedTimestamp = this.estimateTimestamp(listing.listingId);
                                    listing.createdTimestamp = new Date(estimatedTimestamp).toISOString();
                                } else {
                                    captureRealTimestamp(listing);
                                }
                            }
                        }

                        // Process bids
                        if (orderBook.bids) {
                            for (const listing of orderBook.bids) {
                                if (!listing.createdTimestamp && listing.listingId) {
                                    const estimatedTimestamp = this.estimateTimestamp(listing.listingId);
                                    listing.createdTimestamp = new Date(estimatedTimestamp).toISOString();
                                } else {
                                    captureRealTimestamp(listing);
                                }
                            }
                        }
                    }
                }

                if (observedAnchors.length > 0) {
                    this.addAnchors(observedAnchors);
                }

                // Store with timestamp for staleness tracking
                this._cacheOrderBook(itemHrid, data.marketItemOrderBooks);

                this.currentItemHrid = itemHrid; // Track current item

                // Update market API with fresh prices from order book — every
                // level in one call, so the price listeners hear once per book
                if (orderBooks) {
                    const patches = [];
                    const collect = (orderBook, enhancementLevel) => {
                        if (!orderBook) return; // Skip empty slots in sparse array
                        const topAsk = orderBook.asks?.[0]?.price ?? null;
                        const bids = orderBook.bids;
                        const topBid = bids?.length > 0 ? bids[0].price : null;

                        // A level the game sends with nothing on either side has emptied: patch it
                        // too, or the last price seen there keeps reading as a live quote.
                        // updatePrices drops it when there was no price to blank.
                        patches.push({ itemHrid, enhancementLevel, ask: topAsk, bid: topBid });
                    };
                    if (Array.isArray(orderBooks)) {
                        // Enhancement level is the ARRAY INDEX
                        orderBooks.forEach(collect);
                    } else {
                        // Fallback: Handle object format { "0": {...}, "5": {...} }
                        for (const [level, orderBook] of Object.entries(orderBooks)) {
                            collect(orderBook, parseInt(level, 10));
                        }
                    }
                    if (patches.length > 0) {
                        marketAPI.updatePrices(patches, { pageOrderBook: true });
                    }
                }

                // The save and the repaint wait for the burst to end
                this._scheduleOrderBookRepaint();
            }
        };

        dataManager.on('character_initialized', initHandler);
        dataManager.on('market_listings_updated', updateHandler);
        dataManager.on('market_item_order_books_updated', orderBookHandler);

        // Store for cleanup
        this.unregisterWebSocket = () => {
            dataManager.off('character_initialized', initHandler);
            dataManager.off('market_listings_updated', updateHandler);
            dataManager.off('market_item_order_books_updated', orderBookHandler);
        };
    }

    /**
     * Reconcile knownListings against a full snapshot of currently active listings.
     * Any entry with status 'active' or 'unknown' that is absent from the snapshot
     * is downgraded to 'unknown' — it's no longer active but we don't know why.
     * @param {Array} activeListings - Current active listings from the game snapshot
     */
    _reconcileActiveListings(activeListings) {
        const activeIds = new Set(activeListings.map((l) => l.id));
        let changed = false;
        for (const known of this.knownListings) {
            if (known.status === 'active' && !activeIds.has(known.id)) {
                known.status = 'unknown';
                changed = true;
            }
        }
        if (changed) {
            this._scheduleSave();
        }
    }

    /**
     * Record a listing with its full data
     * @param {Object} listing - Full listing object from WebSocket
     */
    recordListing(listing) {
        this.recordListings([listing]);
    }

    /**
     * Record a batch of listings — a whole snapshot or status update — in one
     * pass: one sort, one rebuild of the estimation points, one (debounced)
     * save, one growth of the anchor pool, however many listings came in.
     * @param {Array<Object>} listings - Full listing objects from WebSocket
     */
    recordListings(listings) {
        if (!Array.isArray(listings) || listings.length === 0) {
            return;
        }

        // One index over the log rather than a scan per listing
        const indexById = new Map();
        this.knownListings.forEach((entry, index) => indexById.set(entry.id, index));

        const newAnchors = [];
        let changed = false;
        let recorded = 0;

        for (const listing of listings) {
            if (!listing || !listing.createdTimestamp) {
                continue;
            }

            const timestamp = new Date(listing.createdTimestamp).getTime();

            // Check if we already have this listing
            const existingIndex = indexById.has(listing.id) ? indexById.get(listing.id) : -1;

            // Determine status (NEVER use listing.status from game data - it's an HRID like "/market_listing_status/active")
            // Priority: new status update from WebSocket > existing status > default unknown
            let status;
            if (listing._toolashaStatus) {
                // Use explicitly set status from updateHandler (canceled/filled detection)
                // This takes priority over existing status (allows status updates)
                status = listing._toolashaStatus;
            } else if (existingIndex !== -1 && this.knownListings[existingIndex].status) {
                // Preserve existing tracked status if no new update
                status = this.knownListings[existingIndex].status;
            } else {
                // Default to unknown for new listings
                status = 'unknown';
            }

            // Add new entry with full data
            const entry = {
                id: listing.id,
                timestamp: timestamp,
                createdTimestamp: listing.createdTimestamp, // ISO string for display
                itemHrid: listing.itemHrid,
                enhancementLevel: listing.enhancementLevel || 0, // For accurate row matching
                price: listing.price,
                orderQuantity: listing.orderQuantity,
                filledQuantity: listing.filledQuantity,
                isSell: listing.isSell,
                status: status,
            };
            // A re-imported row's stamp is what lets it outlive an earlier deletion once it is archived
            const importedAt = existingIndex !== -1 ? this.knownListings[existingIndex].importedAt : undefined;
            if (importedAt !== undefined) entry.importedAt = importedAt;

            if (existingIndex !== -1) {
                // Update existing entry (in case it had incomplete data)
                this.knownListings[existingIndex] = entry;
            } else {
                // Add new entry
                indexById.set(entry.id, this.knownListings.length);
                this.knownListings.push(entry);
            }
            changed = true;
            recorded++;

            // Growth: this id↔time pair is exact, so mirror it into the shared
            // anchor pool too — dedup means re-recording the same id on a later
            // status update is a no-op there.
            newAnchors.push({ id: entry.id, timestamp: entry.timestamp });
        }

        if (!changed) {
            return;
        }

        // Re-sort by ID; retention goes over the log once enough has come in
        // since its last pass, and in any case before the log is saved
        this.knownListings.sort((a, b) => a.id - b.id);
        this._recordedSinceRetention += recorded;
        if (this._recordedSinceRetention >= RETENTION_SWEEP_EVERY) void this._applyRetention();
        this.rebuildEstimationPoints();

        // Save to storage (debounced)
        this._scheduleSave();

        this.addAnchors(newAnchors);
    }

    /**
     * Save the listing log once the current run of listing events has ended.
     *
     * Listing events arrive in runs — a bulk sell is one message per listing,
     * a snapshot carries them all — and each save is a read-merge-write of the
     * whole log. A trailing timer folds a run into one save.
     * @returns {Promise<boolean>} Whether that save landed
     */
    _scheduleSave() {
        if (!this._pendingSave) {
            this._pendingSave = new Promise((resolve) => {
                this._resolvePendingSave = resolve;
                this._saveTimer = setTimeout(() => this._runPendingSave(), LISTING_SAVE_DEBOUNCE_MS);
            });
        }
        return this._pendingSave;
    }

    /**
     * Run the save a scheduled debounce is waiting on, now rather than later.
     * @returns {Promise<boolean>} Whether a save landed (true when none was pending)
     */
    flushPendingSave() {
        if (!this._pendingSave) {
            return this._saveChain || Promise.resolve(true);
        }
        clearTimeout(this._saveTimer);
        const pending = this._pendingSave;
        this._runPendingSave();
        return pending;
    }

    /**
     * Apply retention to the in-memory log and say whether anything left it.
     *
     * Moves rather than drops (see {@link _retire}), so it settles after the archive write. Resets the
     * since-last-pass counter either way: a pass that moved nothing is still a pass.
     * @returns {Promise<boolean>} Whether the log changed
     * @private
     */
    async _applyRetention() {
        this._recordedSinceRetention = 0;
        const owner = this._owner();
        try {
            const before = this.knownListings;
            const retained = await this._retire(before, owner);
            if (!this._ownsMemory(owner) || retained === before) return false;
            this.knownListings = retained;
            this.rebuildEstimationPoints();
            return true;
        } catch (error) {
            console.error('[EstimatedListingAge] Retention pass failed:', error);
            return false;
        }
    }

    /** @private */
    _runPendingSave() {
        const resolve = this._resolvePendingSave;
        this._saveTimer = null;
        this._pendingSave = null;
        this._resolvePendingSave = null;
        // The save applies retention to the fold it writes (moving what it drops into the archive), which
        // is the last moment before the log is written; the batch-count gate has nothing left to do
        this._recordedSinceRetention = 0;
        resolve(this.saveHistoricalData());
    }

    /**
     * Redraw the age columns once the current run of order-book messages has
     * ended, and write the cache out once for the lot.
     */
    _scheduleOrderBookRepaint() {
        if (this._repaintTimer) {
            return;
        }
        this._repaintTimer = setTimeout(() => {
            this._repaintTimer = null;
            this._repaintOrderBooks();
        }, ORDER_BOOK_REPAINT_MS);
    }

    /**
     * The deferred half of an order-book message: persist the cache and, when
     * the age column is on, clear and redraw it with the fresh books.
     */
    _repaintOrderBooks() {
        // Save to storage (debounced)
        this.saveOrderBooksCache();

        // Re-render display elements only if the listing age display is enabled
        if (!showsOrderBookAge()) {
            return;
        }

        // Clear processed flags to re-render with new data
        document.querySelectorAll('.mwi-estimated-age-set').forEach((container) => {
            container.classList.remove('mwi-estimated-age-set');
        });

        // Also clear listing price display flags so Top Order Age updates
        document.querySelectorAll('.mwi-listing-prices-set').forEach((table) => {
            table.classList.remove('mwi-listing-prices-set');
        });

        // Manually re-process any existing containers (handles race condition where
        // container appeared before WebSocket data arrived)
        document.querySelectorAll('[class*="MarketplacePanel_orderBooksContainer"]').forEach((container) => {
            this.processOrderBook(container);
        });
    }

    /**
     * Setup DOM observer to watch for order book table
     */
    setupObserver() {
        // Observe the main order book container
        this.unregisterObserver = domObserver.onClass(
            'EstimatedListingAge',
            'MarketplacePanel_orderBooksContainer',
            (container) => {
                this.processOrderBook(container);
            }
        );
    }

    /**
     * Setup DOM observer for My Listings table to detect expired listings
     */
    setupMyListingsObserver() {
        // Watch for the My Listings table container
        this.unregisterMyListingsObserver = domObserver.onClass(
            'EstimatedListingAge_MyListings',
            // Base class only — onClass matches on a substring, and the game's
            // hash suffix rehashes on every UI rebuild.
            'MarketplacePanel_myListingsTableContainer',
            (container) => {
                this.checkForExpiredListings(container);
            }
        );
    }

    /**
     * Check for expired listings in the My Listings table
     * @param {HTMLElement} container - My Listings table container
     */
    async checkForExpiredListings(container) {
        const tbody = container.querySelector('table tbody');
        if (!tbody) {
            return;
        }

        const rows = tbody.querySelectorAll('tr');
        let idsByRow = null;

        for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
            const row = rows[rowIndex];

            try {
                const allCells = row.querySelectorAll('td');

                // Get status cell (first td)
                const statusCell = allCells[0];
                if (!statusCell) continue;

                const statusText = statusCell.textContent.trim();

                if (statusText !== 'Expired') continue;

                // Extract Type (Buy/Sell)
                const typeCell = allCells[1];
                const typeText = typeCell?.textContent.trim();
                const isSell = typeText === 'Sell';

                // Extract Progress (e.g., "0 / 1")
                // The cell has multiple nested divs. The progress text is in the LAST div overall.
                const progressCell = allCells[2];
                const allDivsInCell = progressCell?.querySelectorAll('div');
                const progressDiv = allDivsInCell ? allDivsInCell[allDivsInCell.length - 1] : null;
                const progressText = progressDiv?.textContent.trim();

                // Counts are grouped, and cut from 100,000 ("405K")
                const quantities = parseQuantityCell(progressText);
                if (!quantities) continue;

                // Extract Price
                const priceCell = allCells[3];
                const priceText = priceCell?.textContent.trim();
                const price = this.parsePrice(priceText);

                if (price === null) continue;

                // Extract item HRID from the row's item icon (disambiguates listings that
                // collide on side/price/quantity across different items)
                let itemHrid = null;
                for (const use of row.querySelectorAll('use')) {
                    const href = use.href && use.href.baseVal ? use.href.baseVal : '';
                    if (href.includes('#')) {
                        const idPart = href.split('#')[1];
                        if (idPart && !idPart.toLowerCase().includes('coin')) {
                            itemHrid = `/items/${idPart}`;
                            break;
                        }
                    }
                }

                // Extract enhancement level (disambiguates two listings of the same item
                // at different levels that happen to share side/price/quantity — a +0 and
                // a +10 of the same equipment can easily collide on all three)
                let enhancementLevel = 0;
                const enhNode = row.querySelector('[class*="enhancementLevel"]');
                if (enhNode && enhNode.textContent) {
                    const enhMatch = enhNode.textContent.match(/\+\s*(\d+)/);
                    if (enhMatch) enhancementLevel = Number(enhMatch[1]);
                }

                // The row's own React key names the listing; only without one is it
                // matched by what it shows
                idsByRow = idsByRow || listingIdsByRow(tbody);
                const rowId = idsByRow.get(row);
                const candidate = { itemHrid, enhancementLevel, isSell, price, ...quantities };

                let matchingListing;
                if (rowId) {
                    matchingListing = this.knownListings.find(
                        (listing) =>
                            String(listing.id) === rowId &&
                            (listing.status === 'active' || listing.status === 'unknown')
                    );
                } else {
                    // Two that fit cannot be told apart, so neither is marked. An
                    // already expired one still counts: it may be this row, seen again
                    const fits = this.knownListings.filter((listing) =>
                        matchesExpiredRow(
                            listing.status === 'expired' ? { ...listing, status: 'unknown' } : listing,
                            candidate
                        )
                    );
                    matchingListing = fits.length === 1 ? fits[0] : null;
                }

                if (matchingListing && matchingListing.status !== 'expired') {
                    matchingListing.status = 'expired';
                    await this.saveHistoricalData();
                }
            } catch (error) {
                console.error(`[EstimatedListingAge] Error processing expired listing row:`, error);
            }
        }
    }

    /**
     * Parse price string (handles K/M/B suffixes)
     * @param {string} priceText - Price text (e.g., "12M", "1.5K", "100")
     * @returns {number|null} Parsed price or null if invalid
     */
    parsePrice(priceText) {
        if (!priceText) return null;

        // Strip a trailing "*" marker: post-rework, My Listings flags any listing
        // whose original limit price differs from its resting boundary price with
        // a "*". The $-anchored regex below would otherwise reject the whole cell.
        const normalized = priceText.trim().toUpperCase().replace(/\*+$/, '').trim();
        const match = normalized.match(new RegExp(`^(${gameDigitsSource()})([KMBT])?$`));

        if (!match) return null;

        // Grouped and decimal-pointed by the game's current locale
        const value = parseGameNumber(match[1]);
        const suffix = match[2];

        if (isNaN(value)) return null;

        switch (suffix) {
            case 'K':
                return Math.round(value * 1000);
            case 'M':
                return Math.round(value * 1000000);
            case 'B':
                return Math.round(value * 1000000000);
            case 'T':
                return Math.round(value * 1000000000000);
            default:
                return Math.round(value);
        }
    }

    /**
     * Process the order book container and inject age estimates
     * @param {HTMLElement} container - Order book container
     */
    processOrderBook(container) {
        if (container.classList.contains('mwi-estimated-age-set')) {
            return;
        }

        // Find the buy and sell tables
        const tables = container.querySelectorAll('table');

        if (tables.length < 2) {
            return; // Need both buy and sell tables
        }

        // Mark as processed
        container.classList.add('mwi-estimated-age-set');

        // Process both tables
        tables.forEach((table) => {
            this.addAgeColumn(table);
        });
    }

    /**
     * Add estimated age column to order book table
     * @param {HTMLElement} table - Order book table
     */
    addAgeColumn(table) {
        const thead = table.querySelector('thead tr');
        const tbody = table.querySelector('tbody');

        if (!thead || !tbody) {
            return;
        }

        // Remove existing age column elements if they exist (RWI pattern)
        thead.querySelectorAll('.mwi-estimated-age-header').forEach((el) => el.remove());
        tbody.querySelectorAll('.mwi-estimated-age-cell').forEach((el) => el.remove());
        releaseListingScroll(table.parentElement || table);

        // Get current item and order book data
        const currentItemHrid = this.getCurrentItemHrid();

        if (!currentItemHrid || !this.orderBooksCache[currentItemHrid]) {
            return;
        }

        const cacheEntry = this.orderBooksCache[currentItemHrid];
        // Support both old format (direct data) and new format ({data, lastUpdated})
        const orderBookData = cacheEntry.data || cacheEntry;

        // Get current enhancement level being viewed
        const enhancementLevel = this.getCurrentEnhancementLevel();

        // Determine if this is buy or sell table (asks = sell, bids = buy)
        const isSellTable =
            table.closest('[class*="orderBookTableContainer"]') ===
            table.closest('[class*="orderBooksContainer"]')?.children[0];

        // Access orderBooks by enhancement level (orderBooks is an object, not array)
        // For non-equipment items, only level 0 exists
        // For equipment, there can be orderBooks[0], orderBooks[1], etc.
        const orderBookAtLevel = orderBookData.orderBooks?.[enhancementLevel];

        if (!orderBookAtLevel) {
            // No order book data for this enhancement level
            return;
        }

        const listings = isSellTable ? orderBookAtLevel.asks || [] : orderBookAtLevel.bids || [];

        // Add header
        const header = document.createElement('th');
        header.classList.add('mwi-estimated-age-header');
        header.textContent = '~Age';
        header.title = 'Estimated listing age (based on listing ID)';
        thead.appendChild(header);

        // Track which of user's listings have been matched to prevent duplicates
        const usedListingIds = new Set();

        // Add age cells to each row
        const rows = tbody.querySelectorAll('tr');
        let index = 0;

        rows.forEach((row) => {
            const cell = document.createElement('td');
            cell.classList.add('mwi-estimated-age-cell');

            // The "Outside current tradable range" grouping row is a real <tr>
            // with no order-book listing behind it. Skip it without consuming an
            // index, or it steals the next listing's age and every row after it
            // shifts out of alignment
            if (row.matches('[class*="MarketplacePanel_outsideRangeSeparator"]')) {
                row.appendChild(cell);
                return;
            }

            if (index < listings.length) {
                // Top 20 listings from order book (use positional indexing like RWI)
                const listing = listings[index];
                const listingId = listing.listingId;

                // Check if this is YOUR listing (and not already matched)
                const yourListing = this.knownListings.find(
                    (known) => known.id === listingId && !usedListingIds.has(known.id)
                );

                if (yourListing) {
                    // Mark this listing as used
                    usedListingIds.add(yourListing.id);

                    // Exact timestamp for your listing
                    const formatted = this.formatTimestamp(yourListing.timestamp);
                    cell.textContent = formatted; // No tilde for exact timestamps
                    cell.style.color = '#00FF00'; // Green for YOUR listing
                    cell.style.fontSize = '0.9em';
                } else {
                    // Estimated timestamp for other listings
                    const estimatedTimestamp = this.estimateTimestamp(listingId);
                    const formatted = this.formatTimestamp(estimatedTimestamp);
                    cell.textContent = `~${formatted}`;
                    cell.style.color = '#999999'; // Gray to indicate estimate
                    cell.style.fontSize = '0.9em';
                }
            } else if (index === listings.length) {
                // Ellipsis row
                cell.textContent = '· · ·';
                cell.style.color = '#666666';
                cell.style.fontSize = '0.9em';
            } else {
                // Beyond top 20 - YOUR listings only
                const hasCancel = row.textContent.includes('Cancel');
                if (hasCancel) {
                    // Extract price and quantity for matching
                    const priceText = row.querySelector('[class*="price"]')?.textContent || '';
                    const quantityText = row.children[0]?.textContent || '';
                    const price = this.parsePrice(priceText);
                    // A null price coerces to 0 in the priceMatch below and can
                    // suppress a correct match, so skip the row (this is inside a
                    // rows.forEach, so return, not continue). Ported from 2.85.0.
                    if (price === null) return;
                    const quantity = this.parseQuantity(quantityText);

                    // Get currently active listings to validate matches
                    const activeListings = dataManager.getMarketListings();
                    const activeListingIds = new Set(activeListings.map((l) => l.id));

                    // Match from knownListings (filtering out already-used and top-20 listings)
                    // Find ALL potential matches, then pick the newest one (highest ID)
                    const allOrderBookIds = new Set(listings.map((l) => l.listingId));
                    const potentialMatches = this.knownListings.filter((listing) => {
                        if (usedListingIds.has(listing.id)) return false;
                        if (allOrderBookIds.has(listing.id)) return false; // Skip top 20
                        if (!activeListingIds.has(listing.id)) return false; // Only match active listings

                        return matchesBeyondTopRow(listing, {
                            itemHrid: currentItemHrid,
                            enhancementLevel,
                            price,
                            quantity,
                            quantitySuffixMultiplier: this.quantitySuffixMultiplier(quantityText),
                            isSell: isSellTable,
                        });
                    });

                    // Pick the first match (oldest ID) to preserve DOM order
                    const matchedListing = potentialMatches.length > 0 ? potentialMatches[0] : null;

                    if (matchedListing) {
                        usedListingIds.add(matchedListing.id);
                        const formatted = this.formatTimestamp(matchedListing.timestamp);
                        cell.textContent = formatted;
                        cell.style.color = '#00FF00'; // Green for YOUR listing
                        cell.style.fontSize = '0.9em';
                    } else {
                        cell.textContent = '~Unknown';
                        cell.style.color = '#666666';
                        cell.style.fontSize = '0.9em';
                    }
                } else {
                    cell.textContent = '· · ·';
                    cell.style.color = '#666666';
                    cell.style.fontSize = '0.9em';
                }
            }

            row.appendChild(cell);
            index++;
        });
        syncListingScroll(table);
    }

    /**
     * Get current item HRID being viewed in order book
     * @returns {string|null} Item HRID or null
     */
    getCurrentItemHrid() {
        // PRIMARY: Check for current item element (same as RWI approach)
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        if (currentItemElement) {
            const useElement = currentItemElement.querySelector('use');
            if (useElement && useElement.href && useElement.href.baseVal) {
                const itemHrid = '/items/' + useElement.href.baseVal.split('#')[1];
                return itemHrid;
            }
        }

        // SECONDARY: Use WebSocket tracked item
        if (this.currentItemHrid) {
            return this.currentItemHrid;
        }

        // TERTIARY: Try to find from YOUR listings in the order book
        const orderBookContainer = document.querySelector('[class*="MarketplacePanel_orderBooksContainer"]');
        if (!orderBookContainer) {
            return null;
        }

        const tables = orderBookContainer.querySelectorAll('table');
        for (const table of tables) {
            const rows = table.querySelectorAll('tbody tr');
            for (const row of rows) {
                const hasCancel = row.textContent.includes('Cancel');
                if (hasCancel) {
                    const priceText = row.querySelector('[class*="price"]')?.textContent || '';
                    const quantityText = row.children[0]?.textContent || '';

                    const price = this.parsePrice(priceText);
                    // parsePrice returns null on empty/invalid text; a null price
                    // coerces to 0 in the match below and can suppress a correct
                    // match, so skip the row (ported from upstream 2.85.0).
                    if (price === null) continue;
                    const quantity = this.parseQuantity(quantityText);

                    // Find matching listings from YOUR listings. Unlike matchesExpiredRow/
                    // matchesBeyondTopRow this cannot also compare itemHrid or enhancementLevel
                    // — the item is exactly what this branch is trying to learn, and no
                    // enhancement badge is available without the current-item element that
                    // sent us to TERTIARY in the first place. So two of your own listings for
                    // different items that happen to share a price and a remaining quantity
                    // are genuinely ambiguous here: return every match rather than only the
                    // first, and only use it when they all agree on the item.
                    const matches = this.knownListings.filter((listing) => {
                        const priceMatch = Math.abs(listing.price - price) < 0.01;
                        const qtyMatch = quantityShownAs(
                            listing.orderQuantity - listing.filledQuantity,
                            quantity,
                            this.quantitySuffixMultiplier(quantityText)
                        );
                        return priceMatch && qtyMatch;
                    });

                    if (matches.length > 0 && matches.every((listing) => listing.itemHrid === matches[0].itemHrid)) {
                        return matches[0].itemHrid;
                    }
                }
            }
        }

        return null;
    }

    /**
     * Get current enhancement level being viewed in order book
     * @returns {number} Enhancement level (0 for non-equipment)
     */
    getCurrentEnhancementLevel() {
        // Check for enhancement level indicator in the current item display
        const currentItemElement = document.querySelector(GAME.MARKETPLACE_CURRENT_ITEM);
        if (currentItemElement) {
            const enhancementElement = currentItemElement.querySelector('[class*="Item_enhancementLevel"]');
            if (enhancementElement) {
                const match = enhancementElement.textContent.match(/\+(\d+)/);
                if (match) {
                    return parseInt(match[1], 10);
                }
            }
        }

        // Default to enhancement level 0 (non-equipment or base equipment)
        return 0;
    }

    /**
     * The abbreviation a quantity is shown with.
     * @param {string} text - Quantity text
     * @returns {number} 1000 for "138K", 1000000 for "10M", 1 for a full figure
     */
    quantitySuffixMultiplier(text) {
        const upper = text.toUpperCase();
        if (upper.includes('K')) return 1000;
        return upper.includes('M') ? 1000000 : 1;
    }

    /**
     * Parse quantity from text (handles K/M suffixes)
     * @param {string} text - Quantity text
     * @returns {number} Quantity value
     */
    parseQuantity(text) {
        const multiplier = this.quantitySuffixMultiplier(text);
        if (multiplier > 1) text = text.replace(multiplier === 1000 ? /K/gi : /M/gi, '');
        // Grouped and decimal-pointed by the game's current locale. The
        // hardcoded `[^0-9.]` this replaces kept every period and dropped
        // every comma unconditionally — right for en-US, but in a
        // period-grouping locale it kept the group separators as if they were
        // part of the number (turning "1.234" into 1234000 rather than 1234)
        // and silently discarded the decimal comma outright.
        const value = parseGameNumber(text, 0);
        return Number.isFinite(value) ? value * multiplier : 0;
    }

    /**
     * Get color based on data staleness
     * @param {number} lastUpdated - Timestamp when data was last updated
     * @returns {string} Color code for display
     */
    getStalenessColor(lastUpdated) {
        if (!lastUpdated) {
            return '#999999'; // Gray for unknown age
        }

        const age = Date.now() - lastUpdated;
        const minutes = age / (60 * 1000);
        const hours = age / (60 * 60 * 1000);

        if (minutes < 15) return '#00AA00'; // < 15 min: dark green (fresh)
        if (hours < 1) return '#00FF00'; // < 1 hour: light green (recent)
        if (hours < 4) return '#FFAA00'; // < 4 hours: yellow (moderate)
        if (hours < 12) return '#FF6600'; // < 12 hours: orange (stale)
        return '#FF0000'; // 12+ hours: red (very stale)
    }

    /**
     * Get tooltip text for staleness
     * @param {number} lastUpdated - Timestamp when data was last updated
     * @returns {string} Tooltip text
     */
    getStalenessTooltip(lastUpdated) {
        if (!lastUpdated) {
            return 'Order book data - Visit market page to refresh';
        }

        const age = Date.now() - lastUpdated;
        const relativeTime = formatRelativeTime(age);
        return `Order book data from ${relativeTime} ago - Visit market page to refresh`;
    }

    /**
     * Estimate timestamp for a listing ID
     * @param {number} listingId - Listing ID to estimate
     * @returns {number} Estimated timestamp in milliseconds
     */
    estimateTimestamp(listingId) {
        const points = this.estimationPoints;

        if (points.length === 0) {
            // No data, assume recent (1 hour ago)
            return serverNow() - 60 * 60 * 1000;
        }

        if (points.length === 1) {
            // Only one data point, use it
            return points[0].timestamp;
        }

        const minId = points[0].id;
        const maxId = points[points.length - 1].id;

        let estimate;
        // Check if ID is within known range
        if (listingId >= minId && listingId <= maxId) {
            estimate = this.linearInterpolation(listingId);
        } else {
            estimate = this.linearRegression(listingId);
        }

        // CRITICAL: Clamp to reasonable bounds. The estimate is on the server's clock
        const now = serverNow();

        // Never allow future timestamps (listings cannot be created in the future)
        if (estimate > now) {
            estimate = now;
        }

        return estimate;
    }

    /**
     * Linear interpolation for IDs within known range
     * @param {number} listingId - Listing ID
     * @returns {number} Estimated timestamp
     */
    linearInterpolation(listingId) {
        const points = this.estimationPoints;

        // Check for exact match
        const exact = points.find((entry) => entry.id === listingId);
        if (exact) {
            return exact.timestamp;
        }

        // Find surrounding points
        let leftIndex = 0;
        let rightIndex = points.length - 1;

        for (let i = 0; i < points.length - 1; i++) {
            if (listingId >= points[i].id && listingId <= points[i + 1].id) {
                leftIndex = i;
                rightIndex = i + 1;
                break;
            }
        }

        const left = points[leftIndex];
        const right = points[rightIndex];

        // Linear interpolation formula
        const idRange = right.id - left.id;
        const idOffset = listingId - left.id;
        const ratio = idOffset / idRange;

        return left.timestamp + ratio * (right.timestamp - left.timestamp);
    }

    /**
     * Linear regression for IDs outside known range
     * @param {number} listingId - Listing ID
     * @returns {number} Estimated timestamp
     */
    linearRegression(listingId) {
        const points = this.estimationPoints;

        // Calculate linear regression slope
        let sumX = 0,
            sumY = 0;
        for (const entry of points) {
            sumX += entry.id;
            sumY += entry.timestamp;
        }

        const n = points.length;
        const meanX = sumX / n;
        const meanY = sumY / n;

        let numerator = 0;
        let denominator = 0;
        for (const entry of points) {
            numerator += (entry.id - meanX) * (entry.timestamp - meanY);
            denominator += (entry.id - meanX) * (entry.id - meanX);
        }

        const slope = numerator / denominator;

        // Get boundary points
        const minId = points[0].id;
        const maxId = points[points.length - 1].id;
        const minTimestamp = points[0].timestamp;
        const maxTimestamp = points[points.length - 1].timestamp;

        // Extrapolate from closest boundary (RWI approach)
        // This prevents drift from large intercept values
        if (listingId > maxId) {
            return slope * (listingId - maxId) + maxTimestamp;
        } else {
            return slope * (listingId - minId) + minTimestamp;
        }
    }

    /**
     * Clear all injected displays
     */
    clearDisplays() {
        // Disable runs in contexts with no DOM at all (tests, a teardown after
        // the page has gone); without this the throw took the rest of disable
        // down with it
        if (typeof document === 'undefined') return;
        document.querySelectorAll('.mwi-estimated-age-set').forEach((container) => {
            container.classList.remove('mwi-estimated-age-set');
        });
        document.querySelectorAll('.mwi-estimated-age-header').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-estimated-age-cell').forEach((el) => el.remove());
        releaseListingScroll(document.documentElement);
    }

    /**
     * Disable the estimated listing age feature
     */
    async disable() {
        // First thing, before anything is unwired and before the flush below
        // yields, so an `initialize()` parked on one of its two storage reads
        // cannot resume into the fields this is about to null or the cache it
        // is about to empty. `_generation` cannot serve here: it is bumped last
        // on purpose, so the flush still counts as this character's write, and
        // the window between the two is exactly where a resumed tail lands.
        this._teardowns += 1;
        try {
            if (this.unregisterWebSocket) {
                this.unregisterWebSocket();
                this.unregisterWebSocket = null;
            }

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unregisterMyListingsObserver) {
                this.unregisterMyListingsObserver();
                this.unregisterMyListingsObserver = null;
            }

            if (this._repaintTimer) {
                clearTimeout(this._repaintTimer);
                this._repaintTimer = null;
            }
            if (this._offBeforeTeardown) {
                this._offBeforeTeardown();
                this._offBeforeTeardown = null;
            }
            // A save still waiting on its debounce goes out now — and is
            // waited for, which is the whole point of flushing it here.
            //
            // `saveHistoricalData` is a read-merge-write: it reads
            // `this.knownListings` again after its probe resumes, so without
            // this await the `finally` below emptied the log first and the
            // flush wrote `[]` over it. The key it lands under is the one the
            // save captured when it was asked for, not whoever is current when
            // it runs — and the registry can only hold the switch back for a
            // teardown that hands it a promise.
            await this.flushPendingSave();

            this.clearDisplays();

            this.isInitialized = false;
        } catch (error) {
            console.error('[Estimated Listing Age] Disable failed part-way:', error);
        } finally {
            // Per-character memory, dropped once the flush above has written it
            // out — and in the `finally` because it must go even if some earlier
            // step threw. The listing log and the order-book cache are stored
            // under the *current* character's key; kept in memory across a
            // switch, they were merged into the next character's stored log
            // (memory winning) and saved back under the new character's key.
            // That is a permanent cross-character pollution no later correct
            // load can undo. The anchor pool is deliberately kept: it is shared
            // calibration data, keyed globally rather than per character.
            //
            // Bumped here rather than at the top of `disable()` so the flush
            // above still counts as this character's: from this point on, work
            // that suspended holding the old log stands down instead of writing
            // the emptiness under whoever's key is current.
            this._generation += 1;
            this.knownListings = [];
            // Scoped like the log, so the arriving character must not inherit them
            this.listingGraves = { removed: {}, clearedThrough: 0 };
            this.estimationPoints = [];
            this.orderBooksCache = {};
            this.currentItemHrid = null;
            this._recordedSinceRetention = 0;
            this.rebuildEstimationPoints();
            this.isInitialized = false;
        }
    }
}

const estimatedListingAge = new EstimatedListingAge();

/*
 * Registered so a cross-device sync PULL combines this log instead of
 * overwriting it. Registration runs at import time, which is long before the
 * earliest pull (the staggered startup pull, 20s+ after load), so the registry
 * is complete by the time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: LISTINGS_STORE,
    base: LISTINGS_BASE,
    merge: mergeListingLogsForSync,
    wantsContext: true,
    // Its own pull fold: see mergeListingLogsForPull. Without it a pull in the orientation where only this
    // device moved would trim this device's log by retention, with no archive write
    pull: mergeListingLogsForPull,
    // Every save folds the stored log and its deletions in its own transaction, the copy further along winning,
    // and `_adoptPulled` reads both back. A restore is a rollback and still latches
    livePullSafe: () => true,
    label: 'Market listing log',
});

/*
 * The anchor pool is the module's other growth-only record, and it lives in a
 * global key rather than a scoped one — so nothing above claimed it and a pull
 * wrote it whole, discarding every calibration point the receiving device had
 * collected. An exact-key registration, since ANCHORS_KEY is not scoped.
 */
registerSyncMerge({
    store: LISTINGS_STORE,
    key: ANCHORS_KEY,
    merge: mergeAnchorPools,
    // Writes fold, and `_adoptPulled` takes the pulled points into the pool in hand
    livePullSafe: () => true,
    label: 'Market listing anchors',
});

/*
 * The tombstones beside the log. Without their own claim a pull would write the
 * downloaded map over this device's, losing the deletions it had recorded — the
 * same whole-key overwrite the log itself is registered against.
 */
registerSyncMerge({
    store: LISTINGS_STORE,
    base: GRAVES_BASE,
    merge: (local, incoming) => mergeListingGraves(local, incoming),
    // Its own pull fold, which ages only the incoming side (see mergeListingGravesForPull). Two parameters, so
    // the registry's third argument can never reach the clock
    pull: (local, incoming) => mergeListingGravesForPull(local, incoming),
    // A pull folds again what is stored inside its own write, so a deletion recorded meanwhile stands, and memory
    // takes the pulled ones in with the log (`_adoptPulled`)
    livePullSafe: () => true,
    label: 'Market listing deletions',
});

onSyncPullApplied((written) => estimatedListingAge._adoptPulled(written));

export default estimatedListingAge;
export {
    ANCHOR_POOL_MAX,
    LISTING_RETENTION_MS,
    LISTING_RETENTION_MAX,
    RETENTION_SWEEP_EVERY,
    applyListingRetention,
    splitListingRetention,
    ORDER_BOOK_CACHE_MAX_ITEMS,
    ORDER_BOOK_PERSISTED_ROWS,
    LISTING_SAVE_DEBOUNCE_MS,
    ORDER_BOOK_REPAINT_MS,
    mergeListingLogs,
    mergeListingLogsForSync,
    mergeListingLogsForPull,
    mergeListingGraves,
    applyListingGraves,
    gravesOf,
    TOMBSTONE_MAX_AGE_MS,
    MAX_LISTING_TOMBSTONES,
    matchesExpiredRow,
    matchesBeyondTopRow,
};
