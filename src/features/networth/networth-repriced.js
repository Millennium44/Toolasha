/**
 * What price changes alone did to net worth, per local day.
 *
 * Each hourly reading is compared with the one before it: for every item (by hrid and enhancement level), house,
 * ability and guild shrine, the units held at both readings times the change in what one unit is valued at. Units
 * gained or spent in between are play, not repricing. The result is added to the day the later reading falls in, which
 * is also the day the "Where the gold came from" panel books that stretch to.
 *
 * Not counted as a price change:
 * - a changed setting, custom price, script version or enhancing stat, where it can have moved the item. That part is
 *   kept apart as `own`, with why. An item valued straight off the order book at both readings is still counted across
 *   a new version, a custom price or new enhancing stats, since none of those move an offer;
 * - the rows an include switch decides (tokens, seals, cowbells), whose whole move is in the history marker's step;
 * - an item with no price at one of the two readings, or valued on an incomplete bill at only one: `apart`.
 *
 * Storage, in the `networthHistory` store and on this device only (sync-ownership.js):
 * - `networthMoversRepricedState_<characterId>`: the last reading (units and value of everything held) and the running
 *   sums of its day, one record rewritten hourly;
 * - `networthMoversRepriced_<characterId>_<YYYY-MM-DD>`: one small record a day, kept {@link RETENTION_DAYS} days.
 * Both are written in one transaction that reads the last reading from storage, so two tabs share one chain of
 * readings and no stretch is counted twice. A day's record is written from the running sums, never added to. Neither
 * touches the net worth history, and a failed write costs that stretch nothing: the next reading spans it.
 *
 * A day's record also keeps what the listed items were priced at after each reading that moved them, for the newest
 * {@link DETAIL_DAYS} days: the gold panel takes the price at the time of a trade from it.
 *
 * Size, measured in `networth-repriced.test.js` with 700 kinds of item that all moved at each of 24 readings: about 16 KB
 * a day, 4 KB once the detail is dropped, so at most 0.8 MB, and 0.3 MB for the one state record.
 */

import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import { registerCharacterScopedPrefix } from '../../utils/chunked-history.js';
import { isUntradableCape } from '../../utils/untradable-cape.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { scriptVersion } from '../../utils/script-version.js';
import { dailyCloseSnapshots, dayEnd, daysBetween, dayStart, localDayId } from './gold-sources.js';
import { changeReach, countedShares, diffSignatures, relevanceContext, stepBetween } from './networth-markers.js';

const STORE_NAME = 'networthHistory';

/** Day record key stem, `networthMoversRepriced_<characterId>_<YYYY-MM-DD>`. See sync-ownership.js for the name */
export const REPRICED_PREFIX = 'networthMoversRepriced';

/** State key stem, `networthMoversRepricedState_<characterId>` */
export const REPRICED_STATE_PREFIX = 'networthMoversRepricedState';

registerCharacterScopedPrefix(STORE_NAME, REPRICED_PREFIX);

/** How many days of records are kept, as the other per-day recorders keep */
export const RETENTION_DAYS = 100;

/** How many days of records keep the price after each reading; older ones keep the day's first and last */
export const DETAIL_DAYS = 31;

/** Readings of one day told apart. Several tabs can take more than one an hour; past this the last one is stretched */
const MAX_TIMES = 48;

/** How far before a window the prices are read: what an item was worth before it was sold may be days old */
const LOOKBACK_DAYS = 7;

/** Where a `top` row holds the prices after each reading */
const STEPS_AT = 9;

/** In place of a reading's index: a price that is no move, the one before the first or after none was held a while */
const HELD_AGAIN = -1;

/** Items a day record keeps the prices of besides its movers, where a change of our own moved them */
const TOP_OWN = 20;

/** Movers a day record keeps, each way */
export const TOP_EACH_WAY = 20;

/** Items whose price appeared or vanished a day record keeps */
export const TOP_APART = 10;

/** An ask at least this many times the best bid is one seller's price, not the market's */
export const ODD_ASK_RATIO = 1.5;

/** A change smaller than this many coins is the rounding of values, not a price */
const ROUNDING_COINS = 1.5;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A stored reading this far ahead of now is a clock that was wrong, not another tab's reading */
const CLOCK_SLACK_MS = 10 * 60 * 1000;

/**
 * A reading this long after the last one starts over instead of making a day of it. Either the clock is wrong, and a
 * record under a date to come would push the real days out, or the game was closed longer than any window shows
 */
const FAR_AHEAD_MS = 35 * DAY_MS;

/** Two readings this close are the same one */
const SAME_READING_MS = 60 * 1000;

/** Of a longer window, less than this recorded says nothing yet of what prices did in it */
const SHORT_MS = 60 * 60 * 1000;

/** An item in an active sell listing, valued net of the market fee, apart from the same item in the bag */
const LISTED = 'listed:';

/** An item nothing priced in full: its value is a floor (1), or its chest key was not taken off (2) */
const FLOOR_PARTIAL = 1;
const FLOOR_KEY = 2;

/** On a stored row beside those: not in the last reading, kept from the one before (see {@link carryAbsent}) */
const CARRIED = 4;

const KIND_BY_ROOT = { items: 'item', house_rooms: 'house', abilities: 'ability', guild_buffs: 'shrine' };

/** What values hang on beside the settings, stamped by the calculator (see readValuationStamps there) */
const STAMPS = ['customPrices', 'bench', 'capeBench', 'artisan', 'chests'];

const roundPrice = (price) => (Math.abs(price) >= 1000 ? Math.round(price) : Math.round(price * 100) / 100);
const near = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= b * 1e-6;
const biggestFirst = (a, b) => Math.abs(b[2]) - Math.abs(a[2]);

/**
 * A short fingerprint of a text, so a long one need not be stored to be compared. Null stays null.
 * @param {string|null|undefined} text - Any text
 * @returns {string|null} 8 hex digits and the length
 */
function fingerprint(text) {
    if (typeof text !== 'string') return null;
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    return `${(hash >>> 0).toString(16)}-${text.length}`;
}

/**
 * Everything a calculation valued, as units and value.
 *
 * A row is `[units, value, floor, offered, gross?]`: `floor` is 0 for a whole price, `offered` 1 when the unit value is
 * an offer on the order book, `gross` the value before the market fee where that differs. The same item in the bag,
 * worn, held as an ability book or waiting in a finished listing is one row; the units of an active sell listing are
 * another, since they are valued net of the fee. A house or shrine is one unit of its level, and its level is in the
 * key, so buying a level is not a price. An ability is the books its level took. What the player excluded is in as
 * well: the history's total, whose change this explains, holds it.
 * @param {Object} data - The calculator's result
 * @returns {{rows: Object<string, Array<number>>, quotes: Map<string, {ask: number|null, bid: number|null}>,
 *   coins: number}} Rows by key (`<hrid>|<level>`, a listed one prefixed), the offers of each item by the same key
 *   without the prefix, and every coin, those in listings included
 */
export function holdingsOf(data) {
    const rows = {};
    const quotes = new Map();
    let coins = data?.coins || 0;
    const add = (key, units, value, { floor = 0, gross = value } = {}) => {
        if (!(units > 0)) return;
        const amount = value > 0 ? value : 0;
        const row = rows[key];
        if (row) {
            row[0] += units;
            row[1] += amount;
            row[2] |= floor;
            row[4] += gross > 0 ? gross : 0;
        } else {
            rows[key] = [units, amount, floor, 0, gross > 0 ? gross : 0];
        }
    };
    const addItem = (item, units, value, { listed = false, gross = value } = {}) => {
        if (!item?.itemHrid || item.itemHrid === '/items/coin') return;
        const key = `${item.itemHrid}|${item.enhancementLevel || 0}`;
        if (item.quote) quotes.set(key, item.quote);
        const floor = (item.partial ? FLOOR_PARTIAL : 0) | (item.keyUnpriced ? FLOOR_KEY : 0);
        add(listed ? LISTED + key : key, units, value, { floor, gross });
    };

    const { inventory, equipped, listings } = data?.currentAssets || {};
    const left = data?.excludedRows || {};
    for (const item of left.items || []) addItem(item, item.count, item.value);
    for (const item of inventory?.breakdown || []) addItem(item, item.count, item.value);
    for (const item of equipped?.breakdown || []) addItem(item, 1, item.value);
    // Excluded listings keep their rows here, and count for nothing in the section's own value
    for (const listing of listings?.breakdown || []) {
        const { count, gross, net = 0, handedBack } = listing.goods || {};
        coins += (listing.value || 0) - net;
        addItem(listing, count, net, { listed: !handedBack, gross });
    }

    const fixed = data?.fixedAssets || {};
    for (const book of fixed.abilityBooks?.breakdown || []) addItem(book, book.count, book.value);
    const both = (kept, out) => [...(kept || []), ...(out || [])];
    for (const room of both(fixed.houses?.breakdown, left.houses)) add(`${room.hrid}|${room.level}`, 1, room.cost);
    for (const ability of both(fixed.abilities?.breakdown, left.abilities)) {
        add(`${ability.hrid}|0`, ability.books, ability.cost);
    }
    for (const shrine of both(fixed.guildShrines?.breakdown, left.guildShrines)) {
        const short = shrine.unpriced?.length > 0 || (shrine.tokens > 0 && !(shrine.tokenGold > 0));
        add(`${shrine.hrid}|${shrine.level}`, 1, shrine.cost, { floor: short ? FLOOR_PARTIAL : 0 });
    }

    for (const [key, row] of Object.entries(rows)) {
        const quote = quotes.get(itemKeyOf(key));
        const unit = row[4] / row[0];
        const middle = quote?.ask > 0 && quote?.bid > 0 ? (quote.ask + quote.bid) / 2 : 0;
        row[3] = quote && (near(unit, quote.ask) || near(unit, quote.bid) || near(unit, middle)) ? 1 : 0;
        row[1] = Math.round(row[1]);
        row[4] = Math.round(row[4]);
        if (row[4] === row[1]) row.length = 4;
    }
    return { rows, quotes, coins };
}

/** @returns {string} A row key without the mark of a listing */
function itemKeyOf(key) {
    return key.startsWith(LISTED) ? key.slice(LISTED.length) : key;
}

/**
 * A row key's parts.
 * @param {string} key - `<hrid>|<level>`
 * @returns {{hrid: string, level: number}}
 */
function splitKey(key) {
    const at = key.lastIndexOf('|');
    return { hrid: key.slice(0, at), level: Number(key.slice(at + 1)) || 0 };
}

/**
 * A reading of everything held, with what it was valued under.
 * @param {Object} params - Inputs
 * @param {string} params.characterId - Whose
 * @param {number} params.t - When
 * @param {Object} params.data - The calculator's result
 * @param {number|null} [params.total] - The history point's total
 * @param {Array<Object>} [params.history] - The history's points, this one among them, for their setting-change markers
 * @returns {Object} The reading {@link foldReading} takes
 */
export function readingOf({ characterId, t, data, total = null, history = [] }) {
    let ironCow = false;
    try {
        ironCow = isIronCowCharacter() === true;
    } catch {
        // Not known: an Iron Cow setting is then read as one that changes nothing here
    }
    const { rows, quotes, coins } = holdingsOf(data);
    const listed = Object.values(rows);
    const seen = listed.reduce((sum, row) => sum + row[1], coins);
    const shares = countedShares(history);
    return {
        cid: characterId,
        t,
        total,
        // The total holds something the rows do not (beyond their rounding), whose price moves would go unseen
        loose: !(Math.abs(total - seen) <= listed.length + ROUNDING_COINS),
        // What each setting-change marker's step counts, and the changes it is of
        marks: [...shares].map(([at, share]) => ({
            t: at,
            step: Number.isFinite(share.step) ? share.step : 0,
            measured: Number.isFinite(share.step)
                ? (history.find((point) => point.t === at)?.marker?.changes || [])
                      .filter((change) => Number.isFinite(change.step))
                      .map((change) => change.id)
                : [],
        })),
        settings: data.valuation || null,
        stamps: Object.fromEntries(STAMPS.map((id) => [id, fingerprint(data.valuationFacts?.stamps?.[id])])),
        version: scriptVersion(),
        relevance: relevanceContext(data, ironCow),
        rows,
        quotes,
    };
}

/** @returns {Object} The running sums of a day nothing has been added to */
function emptyDay(cid, d, { t, total = null }) {
    return {
        cid,
        d,
        from: t,
        fromTotal: total,
        through: t,
        throughTotal: total,
        reads: 0,
        times: [],
        own: 0,
        why: [],
        items: {},
        apart: {},
        stepped: 0,
        absent: 0,
        loose: false,
    };
}

/**
 * How far the price alone moved an item held at both readings, wherever it was held.
 *
 * Units that stayed in the bag or in a listing move by what they count for there. Units that went from one to the other
 * move by the change in price before the market fee, at the rate of the place they are in now: the fee itself is what
 * listing or taking back cost, not a price.
 * @param {Array<number>|undefined} bagWas - The bag's row at the earlier reading
 * @param {Array<number>|undefined} listWas - The listings' row then
 * @param {Array<number>|undefined} bagNow - The bag's row now
 * @param {Array<number>|undefined} listNow - The listings' row now
 * @returns {number} Coins
 */
function priceMove(bagWas, listWas, bagNow, listNow) {
    const units = (row) => row?.[0] || 0;
    const counted = (row) => row[1] / row[0];
    const gross = (row) => (row[4] ?? row[1]) / row[0];
    const stayedInBag = Math.min(units(bagWas), units(bagNow));
    const stayedListed = Math.min(units(listWas), units(listNow));
    const listed = Math.min(units(bagWas) - stayedInBag, units(listNow) - stayedListed);
    const takenBack = Math.min(units(listWas) - stayedListed, units(bagNow) - stayedInBag);
    let move = 0;
    if (stayedInBag > 0) move += stayedInBag * (counted(bagNow) - counted(bagWas));
    if (stayedListed > 0) move += stayedListed * (counted(listNow) - counted(listWas));
    if (listed > 0) {
        const rate = gross(listNow) > 0 ? counted(listNow) / gross(listNow) : 1;
        move += listed * (gross(listNow) - gross(bagWas)) * rate;
    }
    if (takenBack > 0) move += takenBack * (gross(bagNow) - gross(listWas));
    return move;
}

/**
 * Add what changed between two readings to a day's running sums.
 *
 * `items[key]` is `[change, old price, new price, units, ask, bid, rests on the ask, steps]`, the old price from
 * before the day's first change and the rest from its last, `units` being all that is held of it by then. `steps` is
 * `[index in the day's times, price after it, ...]`, with the steps of our own changes in it: it is what one unit was
 * valued at, whatever the reason. The index is {@link HELD_AGAIN} where it came back at another price. `apart[key]` is
 * `[amount, price before, price after]`, 0 for none.
 * @param {Object} day - The running sums (changed)
 * @param {Object} before - The stored state
 * @param {Object} reading - The reading being taken
 */
function addChanges(day, before, reading) {
    const changes = diffSignatures(before.settings, reading.settings, reading.relevance);
    // The markers of this stretch. A change is in a step only where one of them says so with a figure
    const marks = reading.marks.filter((mark) => mark.t > before.t && mark.t <= reading.t);
    const isIn = (mark, change) => mark.measured.includes(change.id);
    const measured = changes.filter((change) => marks.some((mark) => isIn(mark, change)));
    const reach = changeReach(measured);
    const unmeasured = changeReach(changes.filter((change) => !measured.includes(change)));
    for (const mark of marks) {
        day.stepped += mark.step;
        // A step taken at another reading than this one, or for a change this stretch does not show, leaves part of
        // the move on its rows unaccounted for
        const here = mark.t === reading.t && mark.measured.every((id) => changes.some((change) => change.id === id));
        if (!here && mark.measured.length > 0) day.loose = true;
    }
    if (before.loose || reading.loose) day.loose = true;

    // Not known is not the same
    const differs = (id) => reading.stamps[id] === null || before.stamps?.[id] !== reading.stamps[id];
    const newVersion = before.version !== reading.version;
    const changed = Object.fromEntries(Object.keys(reading.stamps).map((id) => [id, differs(id)]));

    /**
     * Why a row's move cannot be told from a change of ours, or null when it can.
     * @param {string} hrid - What the row is
     * @param {number} level - Its enhancement level
     * @param {boolean} offered - Valued on an offer at both readings
     * @returns {string|null}
     */
    const ownReason = (hrid, level, offered) => {
        if (reach.all || unmeasured.all || unmeasured.governs(hrid)) return 'settings';
        if (offered) return null;
        if (newVersion) return 'version';
        if (changed.customPrices) return 'custom prices';
        if (!hrid.startsWith('/items/')) return null;
        if (changed.chests) return 'settings';
        if (changed.artisan) return 'Artisan bonus';
        const bench = isUntradableCape(hrid) ? changed.capeBench : changed.bench;
        return bench && level > 0 ? 'enhancing stats' : null;
    };

    const keys = new Set(Object.keys(reading.rows).map(itemKeyOf));
    for (const itemKey of keys) {
        const was = [before.rows[itemKey], before.rows[LISTED + itemKey]];
        const now = [reading.rows[itemKey], reading.rows[LISTED + itemKey]];
        const held = (rows) => rows.filter(Boolean);
        if (held(was).length === 0) continue;
        const { hrid, level } = splitKey(itemKey);
        // Its whole move is in the step of a marker
        if (reach.governs(hrid)) continue;

        const change = priceMove(was[0], was[1], now[0], now[1]);
        if (!(Math.abs(change) >= ROUNDING_COINS)) continue;
        const amount = Math.round(change);
        const sum = (rows, of) => held(rows).reduce((total, row) => total + of(row), 0);
        const units = sum(now, (row) => row[0]);
        const priceIn = (rows) => sum(rows, (row) => row[4] ?? row[1]) / sum(rows, (row) => row[0]);
        const floorOf = (rows) => held(rows).reduce((flags, row) => flags | (row[2] & ~CARRIED), 0);
        const oldPrice = roundPrice(priceIn(was));
        const newPrice = roundPrice(priceIn(now));

        const reason = ownReason(
            hrid,
            level,
            [...held(was), ...held(now)].every((row) => row[3] === 1)
        );
        const addStep = (steps, lastPrice) => {
            const at = day.times.length - 1;
            // None was held for a while, and it came back at another price
            if (lastPrice !== oldPrice) steps.push(HELD_AGAIN, oldPrice);
            if (steps.at(-2) === at) steps[steps.length - 1] = newPrice;
            else steps.push(at, newPrice);
        };
        if (reason) {
            day.own += amount;
            if (day.times) {
                // No mover of the day by this: it has a change of 0, and no old price until the market moves it
                const entry = (day.items[itemKey] ??= [0, null, null, units, null, null, 0, []]);
                addStep(entry[7], entry[7].at(-1) ?? entry[1]);
            }
            if (!day.why.includes(reason)) day.why.push(reason);
        } else if (priceIn(was) > 0 !== priceIn(now) > 0 || floorOf(was) !== floorOf(now)) {
            const entry = (day.apart[itemKey] ??= [0, oldPrice, newPrice]);
            entry[0] += amount;
            entry[2] = newPrice;
        } else {
            const entry = (day.items[itemKey] ??= [0, oldPrice]);
            entry[1] ??= oldPrice;
            const quote = reading.quotes.get(itemKey);
            const restsOnAsk = near(priceIn(now), quote?.ask) ? 1 : 0;
            entry.splice(2, 5, newPrice, units, quote?.ask ?? null, quote?.bid ?? null, restsOnAsk);
            if (day.times) addStep((entry[7] ??= []), entry[7]?.at(-1) ?? entry[1]);
            entry[0] += amount;
        }
    }
}

/**
 * Keep the last row of a house, ability or shrine this reading does not hold at all. None of them can be sold, so it is
 * a list that had not arrived (the guild's comes with guild traffic), and its price is compared when it is back. The
 * day counts it out and in again: only when the two do not meet is its value in "the rest" of a split.
 * @param {Object} day - The running sums (changed)
 * @param {Object} before - The stored state
 * @param {Object} reading - The reading being taken (its rows are changed)
 */
function carryAbsent(day, before, reading) {
    const isFixed = (key) => !itemKeyOf(key).startsWith('/items/');
    const held = new Set(
        Object.keys(reading.rows)
            .filter(isFixed)
            .map((key) => splitKey(key).hrid)
    );
    for (const [key, row] of Object.entries(before.rows)) {
        if (!isFixed(key)) continue;
        const wasCarried = (row[2] & CARRIED) !== 0;
        if (held.has(splitKey(key).hrid)) {
            if (wasCarried) day.absent -= 1;
            continue;
        }
        if (!wasCarried) day.absent += 1;
        reading.rows[key] = [row[0], row[1], row[2] | CARRIED, ...row.slice(3)];
    }
}

/**
 * The record a day is stored as, from its running sums.
 * @param {Object} day - The running sums
 * @returns {Object} `{v, cid, d, from, fromTotal, through, throughTotal, reads, sum, up, down, moved, own, why, apart, top,
 *   gone, stepped, loose}`: the readings it runs between and their totals, `sum` every item's change, `top` the largest as `[hrid, level, change, old price, new price, units, ask, bid,
 *   rests on the ask, steps]`, `times` the readings the steps count, in seconds after `from`,
 *   `paths` the steps of items not in `top`, as `[hrid, level, steps]`, which begin with {@link HELD_AGAIN} and the
 *   price before the first of them, `unlisted` how many more of those there were,
 *   `gone` the largest whose price appeared or vanished as `[hrid, level, amount, price before, price after]`
 */
export function dayRecordOf(day) {
    const listed = (entries) =>
        Object.entries(entries)
            .filter(([, entry]) => entry[0] !== 0)
            .map(([key, entry]) => {
                const { hrid, level } = splitKey(key);
                return [hrid, level, ...entry];
            })
            .sort(biggestFirst);
    const items = listed(day.items);
    const gone = listed(day.apart);
    const ups = items.filter((row) => row[2] > 0);
    const downs = items.filter((row) => row[2] < 0);
    const total = (rows) => rows.reduce((sum, row) => sum + row[2], 0);
    const top = [...ups.slice(0, TOP_EACH_WAY), ...downs.slice(0, TOP_EACH_WAY)].sort(biggestFirst);

    // Items the list of movers leaves out though their price was not the same all day: a change of our own moved them,
    // or the market did and back again
    const inTop = new Set(top.map(([hrid, level]) => `${hrid}|${level}`));
    const swing = ([, firstPrice, , units, , , , steps]) =>
        Math.abs(steps.at(-1) - (steps[0] === HELD_AGAIN ? steps[1] : firstPrice)) * units;
    // Their price before the first step has no place of its own in the record, so it goes ahead of the steps
    const pathOf = ([, firstPrice, , , , , , steps]) =>
        steps[0] === HELD_AGAIN ? steps : [HELD_AGAIN, firstPrice, ...steps];
    const others = Object.entries(day.items)
        .map(([key, entry]) => ({ ...splitKey(key), entry }))
        .filter(({ hrid, level, entry }) => {
            const isLeftOut = hrid.startsWith('/items/') && !inTop.has(`${hrid}|${level}`);
            return isLeftOut && entry[7]?.length > 0 && (entry[0] === 0 || day.why.length > 0);
        })
        .sort((a, b) => swing(b.entry) - swing(a.entry));
    return {
        v: 1,
        cid: day.cid,
        d: day.d,
        from: day.from,
        fromTotal: day.fromTotal,
        through: day.through,
        throughTotal: day.throughTotal,
        reads: day.reads,
        sum: total(items),
        up: total(ups),
        down: total(downs),
        moved: items.length,
        own: day.own,
        why: day.why,
        apart: total(gone),
        top,
        gone: gone.slice(0, TOP_APART),
        ...(day.times
            ? {
                  times: day.times,
                  paths: others.slice(0, TOP_OWN).map(({ hrid, level, entry }) => [hrid, level, pathOf(entry)]),
                  unlisted: Math.max(0, others.length - TOP_OWN),
              }
            : {}),
        // What the markers of the stretch held when it was read, and whether some move of it went unseen
        stepped: day.stepped,
        absent: day.absent,
        loose: day.loose,
    };
}

/**
 * Fold a reading into the stored state. Pure: neither argument is changed.
 * @param {Object|null|undefined} state - What is stored, if anything
 * @param {Object} reading - From {@link readingOf}
 * @returns {{state: Object, day: Object|null}|null} The next state and the day's record (null after a first reading,
 *   which has nothing to be compared with), or null when the stored reading is not older than this one
 */
export function foldReading(state, reading) {
    const { cid, t, total, loose, settings, stamps, version, rows } = reading;
    const next = { v: 1, cid, t, total, loose, settings, stamps, version, rows, day: null };
    const usable = state?.v === 1 && state.cid === cid && Number.isFinite(state.t) && state.rows && state.settings;
    if (!usable || state.t > t + CLOCK_SLACK_MS) return { state: next, day: null };
    if (state.t >= t) return null;
    if (t - state.t > FAR_AHEAD_MS) return { state: next, day: null };

    const d = localDayId(t);
    const day = state.day?.d === d ? structuredClone(state.day) : emptyDay(cid, d, state);
    // Not kept for a day another build added readings to
    const lastTime = day.from + (day.times?.at(-1) ?? 0) * 1000;
    day.times = Array.isArray(day.times) && Math.abs(lastTime - day.through) <= 1000 ? day.times : null;
    if (day.times?.length >= MAX_TIMES) day.times.pop();
    day.times?.push(Math.round((t - day.from) / 1000));
    addChanges(day, state, reading);
    carryAbsent(day, state, reading);
    day.through = t;
    day.throughTotal = total;
    day.reads += 1;
    next.day = day;
    return { state: next, day: dayRecordOf(day) };
}

/**
 * Which of two records of one day stands. They are never added up: both were measured over the same day. The one that
 * covers more of it wins, so a state lost halfway through a day does not replace the day's record with less. A stored
 * one that ends after now was made under a wrong clock, and gives way.
 * @param {Object|null|undefined} held - The stored record
 * @param {Object} fresh - The one just made
 * @returns {Object} One of the two
 */
export function longerRecord(held, fresh) {
    if (held?.v !== 1 || held.cid !== fresh.cid || held.d !== fresh.d) return fresh;
    if (held.through > fresh.through + CLOCK_SLACK_MS) return fresh;
    return held.through - held.from > fresh.through - fresh.from ? held : fresh;
}

const stateKey = (characterId) => `${REPRICED_STATE_PREFIX}_${characterId}`;
const dayKey = (characterId, d) => `${REPRICED_PREFIX}_${characterId}_${d}`;

/**
 * Delete this character's day records from before the window, and the prices after each reading from those older than
 * {@link DETAIL_DAYS}, counted back from the newest day stored besides this one
 * or from now, whichever is earlier: a clock that is ahead for one reading must not empty the record.
 * @param {string} characterId - Whose
 * @param {number} now - The clock
 * @returns {Promise<void>}
 */
async function pruneDays(characterId, now) {
    const keys = await storage.tryGetAllKeys(STORE_NAME);
    // Could not be listed: the next day's first reading tries again
    if (!Array.isArray(keys)) return;
    const prefix = `${REPRICED_PREFIX}_${characterId}_`;
    const days = keys
        .filter((key) => String(key).startsWith(prefix))
        .map((key) => String(key).slice(prefix.length))
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort();
    const newest = days.filter((d) => d !== localDayId(now)).at(-1);
    if (!newest) return;
    const floor = localDayId(Math.min(now, dayEnd(newest)) - RETENTION_DAYS * DAY_MS);
    await Promise.all(days.filter((d) => d < floor).map((d) => storage.delete(dayKey(characterId, d), STORE_NAME)));

    const detailFloor = localDayId(Math.min(now, dayEnd(newest)) - DETAIL_DAYS * DAY_MS);
    const older = days.filter((d) => d >= floor && d < detailFloor).map((d) => dayKey(characterId, d));
    const read = older.length > 0 ? await storage.tryGetMany(older, STORE_NAME) : null;
    const detailed = older.filter((key) => read?.get(key)?.value?.times);
    if (detailed.length === 0) return;
    await storage.updateMany(STORE_NAME, detailed, (values) =>
        Object.fromEntries(
            detailed
                .filter((key) => values[key]?.times && Array.isArray(values[key].top))
                .map((key) => {
                    const { times: _times, paths: _paths, unlisted: _unlisted, ...record } = values[key];
                    return [key, { ...record, top: record.top.map((row) => row.slice(0, STEPS_AT)) }];
                })
        )
    );
}

/**
 * Fold a reading just taken into its day. Never throws. Everything read from the page is read before the first await,
 * and nothing is kept in memory, so a character switch meanwhile cannot mix two characters.
 * @param {{characterId: string, snapshot: {t: number, total: number}, data: Object, history?: Array<Object>}} params -
 *   The history point, its calculation, and the history with the point in it
 * @returns {Promise<boolean>} Whether it was stored
 */
export async function recordRepriced({ characterId, snapshot, data, history = [] }) {
    try {
        if (!characterId || !Number.isFinite(snapshot?.t) || !data?.currentAssets) return false;
        // A reading that could not price everything would show as prices moving. The next good one spans it
        if (data.unavailable || data.marketValuesMissing || data.containersPending) return false;
        if (dataManager.getCurrentCharacterId() !== characterId) return false;

        const reading = readingOf({
            characterId,
            t: snapshot.t,
            total: snapshot.total ?? null,
            history,
            data,
        });
        // A calculation that did not say what it was valued under cannot be told from the next one
        if (!reading.settings) return false;
        const keys = [stateKey(characterId), dayKey(characterId, localDayId(snapshot.t))];
        let newDay = false;
        const stored = await storage.updateMany(STORE_NAME, keys, (values) => {
            const held = values[keys[0]];
            let folded;
            try {
                folded = foldReading(held, reading);
            } catch (error) {
                // A stored state that cannot be read would fail every hour from here on: start again from this reading
                console.warn('[NetworthRepriced] The last reading could not be compared; starting again:', error);
                folded = foldReading(null, reading);
            }
            if (!folded) return undefined;
            newDay = Boolean(folded.day) && held?.day?.d !== folded.day.d;
            const changed = { [keys[0]]: folded.state };
            if (folded.day) {
                const kept = longerRecord(values[keys[1]], folded.day);
                if (kept === folded.day) changed[keys[1]] = kept;
            }
            return changed;
        });
        if (!stored) return false;
        if (newDay) await pruneDays(characterId, snapshot.t);
        return stored.written.length > 0;
    } catch (error) {
        console.warn('[NetworthRepriced] Recording failed:', error);
        return false;
    }
}

/**
 * A move without its two prices where they contradict it: units sold, or a change of our own, between two moves can
 * leave a gain beside a lower price, which explains nothing.
 * @param {Object} mover - From {@link moverOf} or merged from several
 * @returns {Object}
 */
function withSoundPrices(mover) {
    const agree = Math.sign(mover.newPrice - mover.oldPrice) === Math.sign(mover.change);
    return agree ? mover : { ...mover, oldPrice: null, newPrice: null };
}

/**
 * What each record from a day on says of the prices of the items in its list.
 * @param {Map<string, Object>} byDay - From {@link withoutOverlaps}
 * @param {string} firstDay - Day id
 * @returns {Array<Object>} `{from, through, whole, items: [{hrid, level, steps: [{from, through, oldPrice, newPrice}]}]}`,
 *   oldest first. A step lies between two readings, or, where only the day's two prices are kept, spans the record.
 *   The first `oldPrice` is null in a record made before `paths` kept it.
 *   `whole` is whether every item whose price moved, for whatever reason, is among them
 */
function pricesSince(byDay, firstDay) {
    return [...byDay.values()]
        .filter((record) => record.d >= firstDay)
        .map(({ from, through, times, moved, why, top, paths = [], unlisted }) => {
            const hasOwn = why?.length > 0;
            const itemOf = (hrid, level, oldPrice, newPrice, path) => {
                // Not kept that long, or from a build that did not keep it. The two prices leave out our own changes
                if (!Array.isArray(path) || !Array.isArray(times)) {
                    return hasOwn ? null : { hrid, level, steps: [{ from, through, oldPrice, newPrice }] };
                }
                const steps = [];
                const readAt = (index) => (index < 0 ? from : from + times[index] * 1000);
                for (let i = 0, price = oldPrice; i < path.length; price = path[i + 1], i += 2) {
                    const index = path[i];
                    if (index === HELD_AGAIN) continue;
                    steps.push({
                        from: readAt(index - 1),
                        through: readAt(index),
                        oldPrice: price,
                        newPrice: path[i + 1],
                    });
                }
                return { hrid, level, steps };
            };
            const items = [
                ...top.map((row) => itemOf(row[0], row[1], row[3], row[4], row[STEPS_AT])),
                ...paths.map(([hrid, level, path]) => itemOf(hrid, level, null, null, path)),
            ].filter(Boolean);
            return { from, through, whole: moved <= top.length && (hasOwn ? unlisted === 0 : !unlisted), items };
        });
}

/**
 * A stored mover as the panel reads it.
 * @param {Array} row - From a day record's `top`
 * @returns {Object} See {@link repricedInWindow}
 */
function moverOf([hrid, level, change, oldPrice, newPrice, units, ask, bid, restsOnAsk]) {
    return {
        hrid,
        level,
        kind: KIND_BY_ROOT[hrid.split('/')[1]] || 'item',
        change,
        oldPrice,
        newPrice,
        units,
        ask,
        bid,
        restsOnAsk: restsOnAsk === 1,
        oddAsk: restsOnAsk === 1 && bid > 0 && ask >= bid * ODD_ASK_RATIO,
    };
}

/** @returns {string} The first day whose prices are read for a window that starts at `from` */
const lookbackDay = (from) => localDayId(from - LOOKBACK_DAYS * DAY_MS);

const goneOf = ([hrid, level, amount, oldPrice, newPrice]) => ({
    hrid,
    level,
    kind: KIND_BY_ROOT[hrid.split('/')[1]] || 'item',
    amount,
    oldPrice: oldPrice || null,
    newPrice: newPrice || null,
});

/**
 * One list per item over several days: changes added up, the first old price and everything else from the last day.
 * @param {Array<Object>} days - Per-day lists' entries, oldest first
 * @param {string} field - What to add up
 * @returns {Array<Object>} Largest first
 */
function mergedByItem(days, field) {
    const byItem = new Map();
    for (const entry of days) {
        const key = `${entry.hrid}|${entry.level}`;
        const held = byItem.get(key);
        byItem.set(
            key,
            held ? { ...entry, [field]: held[field] + entry[field], oldPrice: held.oldPrice } : { ...entry }
        );
    }
    return [...byItem.values()]
        .filter((entry) => entry[field] !== 0)
        .sort((a, b) => Math.abs(b[field]) - Math.abs(a[field]));
}

/** The sums of some day records */
function sumsOf(records) {
    const total = (field) => records.reduce((sum, record) => sum + (record[field] || 0), 0);
    return { repriced: total('sum'), up: total('up'), down: total('down'), own: total('own'), apart: total('apart') };
}

const isSame = (a, b) => Math.abs(a - b) <= SAME_READING_MS;

/** The history drops the points in the middle of a flat run, so a close can stand for a later reading of its total */
const isClose = (t, total, point) => isSame(t, point.t) || (t > point.t && total === point.total);

/**
 * The change between two closes, split into what prices did, what a setting did and the rest.
 * @param {Array<Object>} records - The day records in between, oldest first
 * @param {Object} open - The earlier close
 * @param {Object} close - The later close
 * @param {Array<Object>} series - The history
 * @returns {Object} `{net, repriced, settingChange, own, apart, rest, exact}`; the five parts add up to `net`
 */
function splitBetween(records, open, close, series) {
    const net = close.total - open.total;
    const { repriced, own, apart } = sumsOf(records);
    const settingChange = stepBetween(series, open.t, close.t);
    // The records measure exactly this stretch: from the one close to the other, without a hole or an overlap
    const first = records[0];
    const last = records.at(-1);
    const exact =
        records.length > 0 &&
        isClose(first.from, first.fromTotal, open) &&
        isClose(last.through, last.throughTotal, close) &&
        // Nothing went unseen, and the steps in the series are the ones the records were made beside
        !records.some((record) => record.loose) &&
        records.reduce((sum, record) => sum + (record.absent || 0), 0) === 0 &&
        Math.abs(settingChange - records.reduce((sum, record) => sum + (record.stepped || 0), 0)) <= ROUNDING_COINS &&
        records.every((record, i) => i === 0 || isSame(record.from, records[i - 1].through));
    return { net, repriced, settingChange, own, apart, rest: net - repriced - settingChange - own - apart, exact };
}

/**
 * The records that measure separate stretches, by day. One that begins before the record ahead of it ends counts
 * hours that one already holds (a record brought in from another device or a backup): it is left out, never added.
 * @param {Array<Object>} records - Day records, any order
 * @returns {Map<string, Object>}
 */
function withoutOverlaps(records) {
    const byDay = new Map();
    let through = -Infinity;
    const readable = (records || []).filter((record) => record?.v === 1 && Array.isArray(record.top));
    for (const record of readable.sort((a, b) => (a.d < b.d ? -1 : 1))) {
        if (record.from < through - SAME_READING_MS) continue;
        through = record.through;
        byDay.set(record.d, record);
    }
    return byDay;
}

/**
 * What prices did over a window of local days, from its day records. See {@link repricedInWindow}.
 * @param {Array<Object>} records - Day records, any order; ones from before the window are read for overlaps only, ones
 *   from after it for `prices` only
 * @param {{from: number, to: number, series?: Array<Object>, now?: number}} window - The window, the history's points
 *   and the clock
 * @returns {{days: Array<Object>, totals: Object, prices: Array<Object>}}
 */
export function summarizeRepriced(records, { from, to, series = [], now = to }) {
    const byDay = withoutOverlaps(records);
    const windowDays = daysBetween(from, to);
    const closes = dailyCloseSnapshots(series);
    const closeDays = Object.keys(closes).sort();
    const closeBefore = (day) => closes[closeDays.filter((d) => d < day).at(-1)] || null;
    const held = windowDays.map((day) => byDay.get(day)).filter(Boolean);

    const days = windowDays.map((day) => {
        const record = byDay.get(day);
        const close = closes[day] || null;
        if (!record) {
            // A day with readings but no record of its own is still measured when a later record spans it
            const spanned = held.some((r) => close && r.from < close.t && r.through >= close.t);
            return { day, state: !close ? 'no-reading' : spanned ? 'in-a-later-day' : 'missing' };
        }
        const open = closeBefore(day);
        return {
            day,
            state: 'recorded',
            from: record.from,
            through: record.through,
            // Whole days without a reading before this one, whose price moves are all in it
            coversDays: Math.max(1, daysBetween(record.from, record.through).length - 1),
            ...sumsOf([record]),
            moved: record.moved,
            ownWhy: record.why || [],
            movers: record.top.map(moverOf).map(withSoundPrices),
            priceAppearedOrVanished: (record.gone || []).map(goneOf),
            split: open && close ? splitBetween([record], open, close, series) : null,
        };
    });

    // The window is measured as the panel measures it: from the last close before it (or, with none, the first
    // close in it) to its last close
    const closedInWindow = windowDays.filter((day) => closes[day]);
    const before = windowDays.length > 0 ? closeBefore(windowDays[0]) : null;
    const open = before || closes[closedInWindow[0]] || null;
    const close = closes[closedInWindow.at(-1)] || null;
    const measured = Boolean(open && close && close.t > open.t);
    const counted = measured ? held.filter((r) => r.through > open.t && r.d <= closedInWindow.at(-1)) : held;
    const countedDays = new Set(counted.map((record) => record.d));
    const countedRows = days.flatMap(({ day }) => (countedDays.has(day) ? byDay.get(day).top : []));
    const inTotals = days.filter((day) => countedDays.has(day.day));
    const first = counted[0];
    const isLate = measured && first && first.from > open.t && !isClose(first.from, first.fromTotal, open);
    const isShort = counted.reduce((sum, record) => sum + record.through - record.from, 0) < SHORT_MS;
    const tooShort = Boolean(isLate && isShort);
    return {
        days,
        totals: {
            ...sumsOf(counted),
            ownWhy: [...new Set(inTotals.flatMap((day) => day.ownWhy))],
            movers: mergedByItem(countedRows.map(moverOf), 'change').map(withSoundPrices),
            priceAppearedOrVanished: mergedByItem(
                inTotals.flatMap((day) => day.priceAppearedOrVanished),
                'amount'
            ),
            // The day the history starts on is where the change is measured from, not a day that is missing
            missingDays: days
                .filter((day) => day.state === 'missing' && !(measured && closes[day.day].t <= open.t))
                .map((day) => day.day),
            recordedSince: isLate ? first.from : null,
            tooShort,
            pending: (tooShort || !first) && localDayId(to) >= localDayId(now),
            split: measured && counted.length > 0 ? splitBetween(counted, open, close, series) : null,
        },
        prices: pricesSince(byDay, lookbackDay(from)),
    };
}

/**
 * What prices did to net worth over a window of local days: the one function the gold panel calls.
 *
 * `split` divides a measured change: `net = repriced + settingChange + own + apart + rest`. `rest` is everything that
 * was not a price or a setting: what was earned and spent at the values of its own hour, the gap between what a trade
 * paid and what net worth values the item at, taxes and listing fees, price moves of items held for only part of an
 * hour, and of anything excluded from net worth. Do not add the panel's rows to it: they are the same coins, and are
 * valued at today's prices, so they also hold a later price move of what they brought in. `rest` less the rows is what is
 * still unexplained. Show it as "earned" only where `exact` is true; otherwise it also holds the price moves of the
 * stretch no record covers, or lacks those of one measured on another device.
 * @param {Object} params - What to read
 * @param {number} params.from - Window start, epoch ms
 * @param {number} params.to - Window end, epoch ms
 * @param {Array<Object>} [params.series] - The history's points, markers and all, for the splits
 * @param {number} [params.now] - The clock
 * @returns {Promise<{state: 'ok'|'unreadable'|'stale', characterId: string|null, days: Array<Object>,
 *   totals: Object|null, prices: Array<Object>}>} `stale` when the character changed while reading. A day is `{day, state, from, through,
 *   coversDays, repriced, up, down, moved, own, ownWhy, apart, movers, priceAppearedOrVanished, split}`, its `state`
 *   'recorded', 'missing' (readings, and no record), 'in-a-later-day' or 'no-reading', the last three with nothing else.
 *   `coversDays` above 1 is a stretch the game was closed for. The totals' `movers` come from the days' own lists, so
 *   an item too small for a day's list is in the sums only, and a mover whose two prices would contradict its change has
 *   none. Their `recordedSince` is when the first record begins where that is after the change they measure does, else
 *   null, `tooShort` whether less than an hour of such a window is recorded, and `pending` whether that, or no record at
 *   all, can still change because the window is not over. `prices` is every record from a few days before the window
 *   until now, see {@link pricesSince}: the panel values what was traded in the window at today's price, and takes what
 *   it was worth at the time from these
 */
export async function repricedInWindow({ from, to, series = [], now = Date.now() }) {
    const characterId = dataManager.getCurrentCharacterId() || null;
    const nothing = (state) => ({ state, characterId, days: [], totals: null, prices: [] });
    if (!characterId) return nothing('unreadable');
    try {
        const readDays = async (days) => {
            const read = await storage.tryGetMany(
                days.map((d) => dayKey(characterId, d)),
                STORE_NAME
            );
            return read && [...read.values()].map((probe) => probe.value).filter((r) => r?.cid === characterId);
        };
        const start = dayStart(lookbackDay(from));
        const sinceStart = await readDays(daysBetween(start, Math.max(to, now)));
        if (dataManager.getCurrentCharacterId() !== characterId) return nothing('stale');
        if (!sinceStart) return nothing('unreadable');
        // One that begins before these may overlap a record from before it
        const since = Math.max(Math.min(...sinceStart.map((r) => r.from)), start - RETENTION_DAYS * DAY_MS);
        const earlier = since < start ? await readDays(daysBetween(since, start - 1)) : [];
        if (dataManager.getCurrentCharacterId() !== characterId) return nothing('stale');
        if (!earlier) return nothing('unreadable');
        const records = [...earlier, ...sinceStart];
        return { state: 'ok', characterId, ...summarizeRepriced(records, { from, to, series, now }) };
    } catch (error) {
        console.warn('[NetworthRepriced] Reading failed:', error);
        return nothing('unreadable');
    }
}
