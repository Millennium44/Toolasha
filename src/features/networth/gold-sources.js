/**
 * Gold source attribution.
 *
 * ## The question
 *
 * The net worth history says the account is worth eight hundred million more
 * than it was a week ago. It does not say where that came from, and the honest
 * answer is that nothing in this script knows for certain: net worth is a
 * valuation of everything owned, and it moves when the market moves as readily
 * as when the player earns anything.
 *
 * What the script *does* have is several independent recordings of activity —
 * the loot log, the alchemy session stores, the enhancement sessions, the trade
 * ledger, and (new, alongside this) a per-day production recorder. Each of them
 * can be turned into a number of coins. Adding them up gives a figure that
 * explains *some* of the net worth delta.
 *
 * ## The residual is the point
 *
 * The difference between the measured net worth delta and the sum of the
 * attributed sources is reported as a residual and never distributed across the
 * sources to make the table balance. A residual is real information:
 *
 * - market movement — everything owned repriced, which no activity caused. On days `networth-repriced.js` recorded it is
 *   a part of its own ({@link changeParts}), and only on the others is it in here;
 * - activity older than a recorder's coverage window (the loot log keeps a
 *   bounded number of entries, the combat session history fifty runs);
 * - activity nothing records at all (gifts, guild contributions, trades with
 *   the game's own shops);
 * - valuation drift, because most sources here are priced at *today's* market,
 *   not at the price on the day it happened. Production, offline progress and
 *   what enhancing spent keep the price they were recorded at.
 *
 * A balancing plug hides all four. The residual names them.
 *
 * ## Naming them is not the same as reading them
 *
 * A single grey number still cannot say WHICH of the four it was, and two
 * readings alongside it can:
 *
 * - the **category decomposition** ({@link categoryBreakdown}) differences the
 *   per-asset fields of the same two closes the day's delta comes from, so a
 *   day reads "the whole change is item valuation" or "coins arrived from
 *   something nothing records" rather than only "unexplained";
 * - the **market movement estimate** ({@link marketMovement}) uses the
 *   item-level detail snapshots, each of which priced its holdings at the time
 *   it was taken, to measure price drift on stock held through the last day —
 *   the one thing the today's-prices caveat says this cannot see.
 *
 * Neither is subtracted from anything. The residual stays exactly as large as
 * it falls out.
 *
 * ## Combat has three recordings, and no drop is counted twice
 *
 * - the **battle feed, recorded live** (`combat-loot-recorder.js`): every
 *   `new_battle` carries the run's running loot total, and it is read whenever
 *   the game is open, whatever panel is showing;
 * - the **loot log**, the game's own record, but only sent while its Loot & XP
 *   Log panel is open — so often a stale early snapshot of a run, or nothing;
 * - the **archived runs**, the fifty most recent, plus the one in progress.
 *
 * All three are readings of the same running total — the game counts a run's
 * loot from its `combatStartTime`, and the loot log counts an action's drops
 * from the same start — so they are gathered under the run they recorded and
 * each run is costed as the most any of them had seen by each instant (see
 * {@link combatLootByDay}). Whichever saw furthest into a stretch of time
 * answers for it and the others add only what it missed: the live feed for
 * the hours the tab was open, the loot log or archive for the tail after it
 * closed. A run's total is the most one recording saw, never a sum of two.
 *
 * The offline period belongs to the offline row: the Welcome Back summary is
 * the server's own item delta for it, drops and food included, and a combat
 * recording that ran through it carries the same drops. Every combat recording
 * leaves its share of an offline window to that row.
 *
 * Days no recording covers are counted and reported rather than left to look
 * like days of no combat, and what they were worth stays in the residual.
 *
 * What combat COST is reconciled the same way, from two recordings rather than
 * three: the live record of every combat food and drink whose count fell while
 * the game was open (`item-flow-recorder.js`), and the same fifty archived
 * runs, each carrying its own estimate of what it consumed. A run counts the
 * most either saw, never their sum — see {@link combatConsumablesByDay}.
 *
 * ## A labyrinth run is read the same way
 *
 * Its rewards are a running total too, read live from `labyrinth_updated`, by the loot log and by the labyrinth run
 * ledger, and a run counts the most any of them saw — see {@link labyrinthByDay}. The boxes among them are booked at
 * what net worth carries an unopened one at, so the chest row's share of them is only the luck of the opening.
 *
 * ## Days are local
 *
 * A day here means the day the user experienced, midnight to midnight in
 * their own timezone — the same keying the net worth calendar uses. Storage
 * still CHUNKS some histories by UTC day (`utils/chunked-history.js`), but a
 * chunk id is where a record lives, not what day its own timestamp belongs
 * to; every entry is re-bucketed here from its timestamp.
 *
 * ## Purity
 *
 * Nothing here reads storage, the DOM or the market. Prices arrive as a
 * `price(itemHrid, enhancementLevel)` callback and the recordings arrive as
 * plain arrays, so the arithmetic that decides what a week of play was worth is
 * testable without a game running behind it.
 */

/** Milliseconds in a day */
import {
    getMirrorUsage,
    getOfflineGaps,
    getProtectionUsage,
    standingLevel,
} from '../enhancement/enhancement-session.js';
import { localDayKey, localDayStart } from './networth-calendar.js';
import { countedShares, describeChanges, stepBetween } from './networth-markers.js';
import { ownPlayer } from '../../utils/combat-players.js';
import { MARKET_TAX } from '../../utils/profit-constants.js';
import { ALCHEMY_BONUS_DROPS, getAlchemyTypeFromActionHrid } from '../../utils/alchemy-fees.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { LABYRINTH_RUN_PREFIX, labyrinthRunStamp } from '../../utils/labyrinth-session.js';

/**
 * How many archived combat runs the history keeps, when the caller does not
 * say. The real bound is `MAX_SESSIONS` in `combat-session-history.js`; it is
 * passed in rather than imported so this module stays free of storage, and
 * mirrored here so a caller that forgets still reports an honest limit.
 */
export const DEFAULT_SESSION_CAP = 50;

/** Gathering action types, whose loot log entries are gathered output */
export const GATHERING_ACTION_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];

/**
 * The rows whose figure counts items at their price, and so go short (or, for a cost, too low) when an item has none:
 * the income rows read "≥" and the cost rows "~", and so does a row that holds both. Chests, enhancement, production and the marketplace carry their own
 * counters, which this does not repeat, and so do the alchemy runs: here alchemy is its side drops only.
 */
export const PRICED_SOURCE_KINDS = {
    combat: 'income',
    labyrinth: 'both',
    gathering: 'income',
    tasks: 'income',
    alchemy: 'income',
    consumables: 'cost',
    dungeonKeys: 'cost',
    skillingDrinks: 'cost',
};

/** The attributed sources, in the order the panel stacks and lists them */
export const SOURCE_KEYS = [
    'combat',
    'labyrinth',
    'gathering',
    'production',
    'tasks',
    'taskRerolls',
    'chests',
    'alchemy',
    'enhancement',
    'marketplace',
    'offline',
    'consumables',
    'dungeonKeys',
    'skillingDrinks',
    'marketTax',
];

/** Display names, and what each one is actually measuring */
export const SOURCE_META = {
    combat: {
        label: 'Combat drops',
        measured: true,
        source: 'Battle feed recorded live, with the loot log and archived runs for what it missed',
        note:
            'Your own share of every combat drop, priced at today’s market. The battle feed is recorded whenever ' +
            'the game is open; the loot log (only sent while its panel is open) and the ' +
            DEFAULT_SESSION_CAP +
            ' most recent ' +
            'archived runs fill in what the feed did not see. Each run counts the most any one of them saw, never ' +
            'two added together, and time spent offline is left to the offline row. The live record is ' +
            'forward-only — it starts the day it was installed.',
    },
    labyrinth: {
        label: 'Labyrinth',
        measured: true,
        source: 'Labyrinth runs recorded live, with the loot log and the labyrinth run ledger',
        note:
            'The boxes, tokens, runes and other rewards of your labyrinth runs, less the torches, shrouds, beacons and ' +
            'crates they used. Everything counts at the value net worth gives it: a box at what it holds unopened (what ' +
            'comes out of it beyond that is in the chest row), a token not at all while net worth leaves tokens out. ' +
            'Supplies are taken off when a run starts and what is left of them comes back when it ends; a run still ' +
            'going has none taken off yet. Spending tokens in the shop is a swap and is not counted. Each run counts ' +
            'the most any one record saw, and time spent offline is left to the offline row.',
    },
    gathering: {
        label: 'Gathering',
        measured: true,
        source: 'Gathering completions recorded live, with the loot log for what they missed',
        note:
            'Milking, foraging and woodcutting drops, priced at today’s market. Every completion is recorded ' +
            'while the game is open; the loot log (only sent while its panel is open) fills in the time the tab ' +
            'was closed. Over any stretch the larger of the two counts, never both, and time spent offline is ' +
            'left to the offline row. The live record is forward-only — it starts the day it was installed.',
    },
    production: {
        label: 'Production',
        measured: false,
        source: 'Production income recorder',
        note:
            'Outputs minus inputs for cooking, brewing, crafting, tailoring and cheesesmithing, ' +
            'estimated from the recipe and the number of actions completed — rare extras are not counted. Priced ' +
            'when the actions completed, not at today’s market.',
    },
    tasks: {
        label: 'Tasks',
        measured: true,
        source: 'Task completion tracker',
        note:
            'What the task board actually paid: the coins, task tokens and items itemised in the reward payload of ' +
            'every task you claimed while the tracker was listening. Tokens and items are priced at today’s market; ' +
            'the coins are face value. Only the last eight weeks of claims are kept.',
    },
    taskRerolls: {
        label: 'Task rerolls',
        measured: true,
        source: 'Task reroll tracker',
        note:
            'Coins and cowbells spent rerolling tasks, booked on the day each task left the board — the tracker ' +
            'learns a task’s final reroll count only then, so a reroll paid late one night can land on the next ' +
            'day. Cowbells count at the value net worth gives them, and not at all when net worth leaves them ' +
            'out. Only tasks that left the board while the tracker was listening; the last two thousand are kept.',
    },
    chests: {
        label: 'Chest luck',
        measured: true,
        source: 'Chest opening recorder',
        note:
            'Only the luck: what came out of the chests and boxes you opened, less what they and their keys were ' +
            'worth. An unopened chest is already in your net worth at its expected value, so opening one only ' +
            'moves the account by the difference, which is as often negative as positive. The line under the row ' +
            'has both sides.',
    },
    alchemy: {
        label: 'Alchemy',
        measured: true,
        source: 'Alchemy session stores, with the loot log for the side drops',
        note:
            'Recorded transmute, decompose and coinify results, less the items, catalysts and coin fees spent. ' +
            'The side drops (Alchemy Essence, Artisan’s Crates) come from the loot log, which the game only sends ' +
            'while its panel is open, so some can be missing. Time spent offline is left to the offline row.',
    },
    enhancement: {
        label: 'Enhancement',
        measured: true,
        source: 'Enhancement sessions',
        note:
            'What each item gained in value by being enhanced, at today’s market, less the materials, coins and ' +
            'protections spent, at the price when they were spent.',
    },
    marketplace: {
        label: 'Marketplace',
        measured: true,
        source: 'Trade ledger',
        note:
            'What each of your own filled orders did to your net worth, priced at today’s market: a buy adds ' +
            'what the items are worth less the coins paid, a sell the coins it raised before tax less what the ' +
            'items were worth. Instant buys and sells place an order too, so they are included. Counted on the ' +
            'day each fill lands; the tax is its own row.',
    },
    offline: {
        label: 'Offline progress',
        measured: true,
        source: 'Production income recorder',
        note:
            'The Welcome Back summary, priced as it arrives and after market tax, unlike the other rows, which ' +
            'count items before tax. Nothing before the recorder existed can be recovered.',
    },
    consumables: {
        label: 'Consumables',
        measured: true,
        source: 'Item flow recorder, with the archived runs for what it missed',
        note:
            'Food and drinks burned in combat, priced at today’s market. Each one is counted live as its own ' +
            'count falls by one while a combat action runs and the game is open, and the archived runs (the ' +
            DEFAULT_SESSION_CAP +
            ' most recent, each with its own estimate of what it consumed) fill in what the live record ' +
            'did not see. A run counts the most either of them saw, never two added together. What you ate ' +
            'while offline is in the offline row. The live record is forward-only — it starts the day it was ' +
            'installed.',
    },
    dungeonKeys: {
        label: 'Dungeon keys',
        measured: true,
        source: 'Item flow recorder',
        note:
            'Entry keys used up by the dungeon runs you started while the game was open, priced at today’s ' +
            'market. Keys a clear takes are counted with its chests; any other fall counts only when it is a ' +
            'single key, its dungeon is running or starting, and no listing of that key appears alongside. Keys ' +
            'a run took while you were offline are in the offline row. The record is forward-only ' +
            '— it starts the day it was installed.',
    },
    skillingDrinks: {
        label: 'Skilling drinks',
        measured: true,
        source: 'Item flow recorder',
        note:
            'Teas and other drinks used up while a non-combat action ran and the game was open, priced at ' +
            'today’s market: each one counted as its own count fell by one while it sat in the running ' +
            'skill’s drink slot. Drinks drunk in combat are in the consumables row, and those drunk offline ' +
            'in the offline row. The record is forward-only — it starts the day it was installed.',
    },
    marketTax: {
        label: 'Market tax',
        measured: true,
        source: 'Trade ledger',
        note: 'Tax paid on every filled sell listing, shown apart from the marketplace row it is deducted from.',
    },
};

/**
 * The LOCAL calendar day a timestamp falls in — the day the user experienced.
 * Delegates to the net worth calendar's keying so the two can never disagree.
 * @param {number} t - Milliseconds since the epoch
 * @returns {string} `YYYY-MM-DD`
 */
export function localDayId(t) {
    return localDayKey(Number.isFinite(t) ? t : 0);
}

/**
 * Local midnight at the start of a day id.
 * @param {string} dayId - `YYYY-MM-DD`
 * @returns {number} Milliseconds since the epoch
 */
export function dayStart(dayId) {
    return localDayStart(dayId);
}

/**
 * The last millisecond of a local day, stepping by calendar date.
 *
 * `dayStart + 24h - 1` is a different day on a daylight-saving change: a 23-hour day ends an hour into the
 * next one, which then reads as the day picked.
 * @param {string} dayId - `YYYY-MM-DD`
 * @returns {number} Milliseconds since the epoch
 */
export function dayEnd(dayId) {
    const next = new Date(dayStart(dayId));
    next.setDate(next.getDate() + 1);
    return next.getTime() - 1;
}

/**
 * Local midnight of the first day of a window of `days` local days ending on the day of `to`.
 *
 * Stepped by calendar date: subtracting `(days - 1) * 24h` lands an hour into the wrong day across a
 * daylight-saving change, so a week read as six days or eight.
 * @param {number} to - The window's end, epoch ms
 * @param {number} days - How many local days the window covers
 * @returns {number} Milliseconds since the epoch
 */
export function windowStart(to, days) {
    const first = new Date(dayStart(localDayId(to)));
    first.setDate(first.getDate() - (Math.max(1, days) - 1));
    return first.getTime();
}

/**
 * How much of a time span falls in each local day it touches.
 *
 * A zero-length span (a session with no recorded duration) is its start day,
 * whole. Days step by calendar date, so DST days weigh their real length.
 *
 * @param {number} from - Span start, epoch ms
 * @param {number} to - Span end, epoch ms
 * @returns {Array<{day: string, share: number}>} Shares summing to 1
 */
export function daySharesOfSpan(from, to) {
    if (!Number.isFinite(from)) return [];
    if (!Number.isFinite(to) || to <= from) return [{ day: localDayId(from), share: 1 }];

    const total = to - from;
    const shares = [];
    const cursor = new Date(dayStart(localDayId(from)));
    while (cursor.getTime() < to) {
        const start = cursor.getTime();
        cursor.setDate(cursor.getDate() + 1);
        const overlap = Math.min(to, cursor.getTime()) - Math.max(from, start);
        if (overlap > 0) shares.push({ day: localDayId(start), share: overlap / total });
    }
    return shares;
}

/**
 * The day ids a window covers, oldest first.
 * @param {number} from - Window start
 * @param {number} to - Window end
 * @returns {Array<string>} Day ids
 */
export function daysBetween(from, to) {
    const days = [];
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return days;
    // Stepped by calendar date rather than 24h, so a DST day (23 or 25 hours)
    // neither repeats nor skips an id
    const cursor = new Date(dayStart(localDayId(from)));
    while (cursor.getTime() <= to) {
        days.push(localDayId(cursor.getTime()));
        cursor.setDate(cursor.getDate() + 1);
    }
    return days;
}

/**
 * Split a loot log drop key into its item and enhancement level.
 * @param {string} key - `/items/foo` or `/items/foo::3`
 * @returns {{itemHrid: string, enhancementLevel: number}} The pair
 */
export function splitDropKey(key) {
    const match = /^(.*)::(\d+)$/.exec(String(key || ''));
    if (!match) return { itemHrid: String(key || ''), enhancementLevel: 0 };
    return { itemHrid: match[1], enhancementLevel: Number(match[2]) || 0 };
}

/** @returns {number} `value` when it is a usable number, else 0 */
function num(value) {
    return Number.isFinite(value) ? value : 0;
}

/**
 * When an alchemy or enhancement session was last seen running.
 *
 * The alchemy trackers keep `lastActivityTime`; the enhancement recorder has
 * always kept `lastUpdateTime` (its last attempt) and `endTime` (set when the
 * target is reached), so it needs nothing new. The latest of whichever exist
 * is the far end of the span. A session stored before any of them existed has
 * none, and gets its start instant back — a zero-length span, which is its
 * start day whole.
 *
 * @param {Object} session - A stored alchemy or enhancement session
 * @param {number} start - The session's start, epoch ms
 * @returns {number} The span end, never earlier than `start`
 */
function sessionSpanEnd(session, start) {
    const end = Math.max(num(session?.lastActivityTime), num(session?.lastUpdateTime), num(session?.endTime));
    return end > start ? end : start;
}

/**
 * The days an enhancement session ran on, and its share of each.
 *
 * A resumed or merged enhancement session is several runs with idle gaps between them: its
 * closed stretches are in `pastActiveSpans` and its current one runs from `segmentStartTime`.
 * Spreading it over start..end as one span put part of its net on days nobody was enhancing —
 * and a merge or resume moved figures already shown for past days. Each stretch gets the share
 * its length is of the session's active time. A session with no stored stretches is one span,
 * as before.
 *
 * @param {Object} session - A stored enhancement session
 * @param {number} start - The session's start, epoch ms
 * @returns {Array<{day: string, share: number}>} Shares summing to 1
 */
export function enhancementDayShares(session, start) {
    const past = Array.isArray(session?.pastActiveSpans) ? session.pastActiveSpans : [];
    if (past.length === 0) return daySharesOfSpan(start, sessionSpanEnd(session, start));

    const segmentStart = num(session.segmentStartTime) || start;
    const spans = past
        .map((span) => ({ from: num(span?.start), to: Math.max(num(span?.start), num(span?.end)) }))
        .filter((span) => span.from > 0);
    spans.push({ from: segmentStart, to: sessionSpanEnd(session, segmentStart) });
    const total = spans.reduce((sum, span) => sum + (span.to - span.from), 0);
    if (!(total > 0)) return daySharesOfSpan(start, start);

    const byDay = new Map();
    for (const span of spans) {
        const length = span.to - span.from;
        if (!(length > 0)) continue;
        for (const { day, share } of daySharesOfSpan(span.from, span.to)) {
            byDay.set(day, (byDay.get(day) || 0) + (share * length) / total);
        }
    }
    return [...byDay].map(([day, share]) => ({ day, share }));
}

/**
 * A blank per-source tally.
 * @returns {Object} Every source key at zero
 */
function emptyTally() {
    const tally = {};
    for (const key of SOURCE_KEYS) tally[key] = 0;
    return tally;
}

/** Coin dropped as loot is coins - face value, no market lookup */
const COIN_HRID = '/items/coin';

/**
 * One drop's unit worth: coin at face value, everything else at market.
 *
 * The pricer knows no price for coin (it has no order book), which silently
 * valued every combat coin drop at nothing and left it in the residual.
 * Face value here rather than in the shared pricer, because the alchemy and
 * enhancement paths already carry their coins through `totalCoinsEarned` and
 * a pricer-level coin would count those twice.
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @param {string} itemHrid
 * @param {number} enhancementLevel
 * @returns {number}
 */
function dropUnitValue(price, itemHrid, enhancementLevel) {
    if (itemHrid === COIN_HRID) return 1;
    return num(price(itemHrid, enhancementLevel));
}

/**
 * What a loot log entry's drops are worth.
 * @param {Object} entry - A loot log entry
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {number} Coins
 */
export function lootEntryValue(entry, price) {
    let total = 0;
    for (const [key, count] of Object.entries(entry?.drops || {})) {
        const { itemHrid, enhancementLevel } = splitDropKey(key);
        total += dropUnitValue(price, itemHrid, enhancementLevel) * num(count);
    }
    return total;
}

/**
 * The archived run's own player.
 *
 * A run is a party's run and its `players` array holds everybody in it, but the
 * gold attribution is one character's ledger: counting the party's loot would
 * credit this account with four people's drops. The current player is flagged,
 * and a solo run recorded before the flag existed falls back to the only player
 * there is; an unflagged *party* run has no honest answer and gets none — see
 * {@link ownPlayer}. That is exactly how the consumables row scopes itself, and
 * the two rows must not disagree about whose run it was.
 *
 * @param {Object} session - An archived combat run
 * @returns {Object|null} The player entry, or null
 */
export function ownCombatPlayer(session) {
    return ownPlayer(session?.players);
}

/**
 * What one archived combat run's loot was worth to this character.
 *
 * The run's loot map is keyed by the game's own slot key with the item inside,
 * so two slots of one item are two entries; every entry is priced the way
 * {@link lootEntryValue} prices a loot log drop — at today's market, with no
 * tax deducted, because the loot log side does not deduct one either and a row
 * fed from both sources must not change character with its source.
 *
 * `items` is how many priced-or-not loot entries the run held, which is what
 * separates "this run dropped nothing worth anything" from "this run recorded
 * no loot at all" — the second is a gap and gets said out loud.
 *
 * @param {Object} session - An archived combat run
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {{value: number, items: number}} Coins, and how many loot entries there were
 */
export function combatSessionLootValue(session, price) {
    const me = ownCombatPlayer(session);
    let value = 0;
    let items = 0;
    for (const entry of Object.values(me?.loot || {})) {
        if (!entry?.itemHrid) continue;
        items += 1;
        value += dropUnitValue(price, entry.itemHrid, num(entry.enhancementLevel)) * num(entry.count);
    }
    return { value, items };
}

/** The per-catalyst counters coinify and decompose sessions keep, from before `catalystsUsed` existed */
const CATALYST_FIELDS = {
    catalystOfCoinificationUsed: '/items/catalyst_of_coinification',
    catalystOfDecompositionUsed: '/items/catalyst_of_decomposition',
    primeCatalystUsed: '/items/prime_catalyst',
};

/**
 * The catalysts an alchemy session spent.
 *
 * `catalystsUsed` (hrid to count) is what every tracker records now and all a transmute session ever had.
 * Coinify and decompose keep the same counts in their own fields too, so the larger of the two is taken. A
 * transmute session from before either was recorded has the catalyst it started with: one a success, as its
 * history viewer counts it.
 *
 * @param {Object} session - A stored alchemy session, tagged with `kind`
 * @returns {Map<string, number>} Item hrid to how many were spent
 */
function catalystsSpent(session) {
    const spent = new Map();
    for (const [hrid, count] of Object.entries(session.catalystsUsed || {})) spent.set(hrid, num(count));
    for (const [field, hrid] of Object.entries(CATALYST_FIELDS)) {
        const count = num(session[field]);
        if (count > (spent.get(hrid) || 0)) spent.set(hrid, count);
    }
    if (session.kind === 'transmute' && !session.catalystsUsed && session.predictedCatalystHrid) {
        spent.set(session.predictedCatalystHrid, num(session.totalSuccesses));
    }
    return spent;
}

/**
 * What one alchemy session added to the account.
 *
 * Outputs less the inputs consumed, the catalysts spent and the coins the game charged. Transmute and
 * decompose record their outputs item by item; coinify records the coins it
 * produced. Every session records attempts, and an attempt consumes one input
 * whether or not it succeeded — which is exactly why alchemy can lose money and
 * why counting only the outputs would be a lie.
 *
 * An input with no market price is not a free one: `price()` returning null
 * for it used to fall through `num()` to zero cost, so a session run on an
 * unpriceable material reported its whole gross output as profit — the exact
 * overstatement the production recorder exists to avoid, here for the other
 * ingredient. So a session that spent at least one unpriceable input is not
 * valued at all, the same way an unpriceable enhancement run is not.
 *
 * Every attempt consumes `bulkMultiplier` copies of the input, so the input is charged per copy: the
 * session's recorded multiplier, else the item's own (`bulkOf`), else one. A catalyst that was spent but
 * has no price is the same kind of gap as an unpriceable input, so it also sends the session to the residual
 * rather than costing it nothing.
 *
 * @param {Object} session - A stored alchemy session, tagged with `kind`
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @param {Function} [basisPrice] - Deeper cost-basis lookup for the input
 * @param {Function} [bulkOf] - `(itemHrid) => number|null`, the item's bulk multiplier when the session has none
 * @param {Function} [feeOf] - `(itemHrid, kind, bulk) => number`, the coins the game charges for one attempt
 * @param {Function} [holdingPrice] - What net worth carries an item at, for an output neither lookup can price:
 *   the coins inside a decomposed pouch, a labyrinth token
 * @returns {number|null} Coins, which may be negative, or null when the input
 *   consumed or a spent catalyst could not be priced
 */
export function alchemySessionNet(
    session,
    price,
    basisPrice = price,
    bulkOf = () => null,
    feeOf = () => 0,
    holdingPrice = () => null
) {
    if (!session) return 0;

    let outputs = num(session.totalCoinsEarned);
    for (const [itemHrid, result] of Object.entries(session.results || {})) {
        const count = num(result?.count);
        if (count <= 0) continue;
        // The same basis fallback the input gets, or the books don't balance:
        // transmuting a cape into another unpriced cape charged the full
        // material cost going in and credited nothing coming out, so cycling
        // one cape three times read as three capes lost. Priced symmetrically,
        // a returned item cancels a consumed one and only the real loss nets.
        let unit = price(itemHrid, 0);
        if (!Number.isFinite(unit)) unit = basisPrice(itemHrid, 0);
        if (!Number.isFinite(unit)) unit = holdingPrice(itemHrid, 0);
        outputs += Number.isFinite(unit) ? unit * count : num(result?.totalValue);
    }

    const attempts = num(session.totalAttempts);
    // The input consumed is a cost basis, so it gets the deeper fallback: a
    // transmuted cape with no market of its own still has a material cost,
    // and pricing it there beats sending the whole session to the residual
    const inputUnit = basisPrice(session.inputItemHrid, num(session.enhancementLevel));
    if (attempts > 0 && !Number.isFinite(inputUnit)) return null;
    const recordedBulk = Number(session.bulkMultiplier);
    const itemBulk = Number(bulkOf(session.inputItemHrid));
    const bulk = recordedBulk > 0 ? recordedBulk : itemBulk > 0 ? itemBulk : 1;
    const inputs = attempts * bulk * num(inputUnit);

    let catalysts = 0;
    for (const [hrid, used] of catalystsSpent(session)) {
        if (used <= 0) continue;
        const unit = price(hrid, 0);
        if (!Number.isFinite(unit)) return null;
        catalysts += used * unit;
    }

    // Charged on every attempt, won or lost, and recorded nowhere: worked out as the history viewers do
    const fees = attempts * num(feeOf(session.inputItemHrid, session.kind, bulk));

    return outputs - inputs - catalysts - fees;
}

/**
 * What one enhancement session added to the account.
 *
 * The item is worth more at a higher level, and the run cost materials, coins
 * and protections to get there. Both halves are needed: a session that spent
 * two hundred million to add a hundred and fifty million of item value made the
 * account poorer, and reporting only the level gained would show it as income.
 *
 * A session whose item cannot be priced at one of its two levels — high
 * enhancement levels frequently have no market at all — returns null rather
 * than a number built on a missing half.
 *
 * A level the market cannot price still gets the cost-basis fallback, the
 * same one the alchemy input gets: net worth itself carries an unpriced BASE
 * item at its material cost, so measuring the run against that basis is
 * exactly the net worth movement the run caused — a craftable item nobody
 * lists is not a session the panel has to give up on. The basis pricer only
 * answers at level 0 (an expected value or a material cost is a base-item
 * figure and a +8 is worth far more than its +0 materials), so an unpriced
 * HIGH level still nulls the session rather than being mis-valued.
 *
 * @param {Object} session - A stored enhancement session
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @param {Function} [basisPrice] - Deeper cost-basis lookup, tried where the
 *   market is silent
 * @returns {number|null} Coins, which may be negative, or null when unpriceable
 */
export function enhancementSessionNet(session, price, basisPrice = price) {
    if (!session?.itemHrid) return null;
    if (sessionHasUnpricedInput(session)) return null;

    const startLevel = num(session.startLevel);
    const endLevel = num(session.currentLevel ?? session.startLevel);
    let from = price(session.itemHrid, startLevel);
    if (!Number.isFinite(from)) from = basisPrice(session.itemHrid, startLevel);
    let to = price(session.itemHrid, endLevel);
    if (!Number.isFinite(to)) to = basisPrice(session.itemHrid, endLevel);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null;

    return to - from - num(session.totalCost);
}

/**
 * Whether a stored enhancement session consumed an input nothing could price, so its `totalCost`
 * leaves that input out and a gain measured against it would be overstated. The session's own
 * flag, or a recorded material, protection or mirror with units and no cost (sessions from before
 * the flag existed).
 * @param {Object} session - A stored enhancement session
 * @returns {boolean}
 */
function sessionHasUnpricedInput(session) {
    if (session?.hasUnpricedInput === true) return true;
    const materials = Object.values(session?.materialCosts || {});
    if (materials.some((m) => num(m?.count) > 0 && !(num(m?.totalCost) > 0))) return true;
    // Same readings as enhancement-profit's hasUnpricedInput: an older session keeps its mirrors in
    // the protection fields, so protections and mirrors are read with the session helpers
    const protections = getProtectionUsage(session);
    if (protections.count > 0 && !(protections.cost > 0)) return true;
    // A resumed or merged session can total a positive cost while one stored entry is still unpriced
    if (session?.protectionBreakdown) {
        const entries = Object.values(protections.breakdown || {});
        if (entries.some((e) => num(e?.count) > 0 && !(num(e?.totalCost) > 0))) return true;
    }
    const mirrors = getMirrorUsage(session);
    return mirrors.count > 0 && !(mirrors.cost > 0);
}

/**
 * Whether a stored span carries its own leg: the levels it began and ended at and what it spent.
 * @param {Object} span - A `pastActiveSpans` entry
 * @returns {boolean}
 */
function spanHasLeg(span) {
    return (
        Number.isFinite(span?.start) &&
        Number.isFinite(span?.startLevel) &&
        Number.isFinite(span?.endLevel) &&
        Number.isFinite(span?.cost)
    );
}

/**
 * The logins whose offline stretch the offline row holds, and what it counted enhanced items at.
 * @param {Array<Array<number>>} offlineWindows - `[from, to]` epoch ms
 * @param {Array<Object>} productionDays - `production-income-recorder.js` rows
 * @returns {Map<string, Object>} By `from|to`: `{ itemHrid: { level: coins|null } }`, empty when not kept
 */
function offlineLoginsOf(offlineWindows, productionDays) {
    const logins = new Map(offlineWindows.map(([from, to]) => [`${from}|${to}`, {}]));
    for (const row of productionDays || []) {
        for (const [id, levels] of Object.entries(row?.offlineLevels || {})) {
            const key = offlineLoginKey(id);
            if (logins.has(key) && levels) logins.set(key, levels);
        }
    }
    return logins;
}

/**
 * The offline stretches an alchemy run recorded exactly, of the logins the offline row counted.
 *
 * None when they cannot be parts of the run: a hand-corrected import can hold fewer attempts than they do.
 * @param {Object} session - A stored alchemy session
 * @param {Map<string, Object>} offlineLogins - From `offlineLoginsOf`
 * @returns {Array<Object>} Its `offlineGaps` entries, each login once
 */
function bookedAlchemyGaps(session, offlineLogins) {
    const gaps = new Map();
    for (const gap of Array.isArray(session?.offlineGaps) ? session.offlineGaps : []) {
        const key = `${gap?.from}|${gap?.to}`;
        if (offlineLogins.has(key) && !gaps.has(key)) gaps.set(key, gap);
    }
    const booked = [...gaps.values()];
    const attempts = booked.reduce((sum, gap) => sum + num(gap.totalAttempts), 0);
    return attempts > num(session?.totalAttempts) ? [] : booked;
}

/**
 * The lines under the Alchemy row. Every stored session says which action it was; one that does not is in `other`, so
 * that the lines always add up to the row.
 */
export const ALCHEMY_KIND_LABELS = {
    coinify: 'Coinify',
    decompose: 'Decompose',
    transmute: 'Transmute',
    other: 'Other alchemy',
};

/** @returns {Object<string, number>} One zero per alchemy kind */
function emptyAlchemyKinds() {
    return Object.fromEntries(Object.keys(ALCHEMY_KIND_LABELS).map((kind) => [kind, 0]));
}

/**
 * The side drops of the alchemy runs in the loot log: the essence and crates any alchemy action can give on top of its
 * own outputs. The session trackers leave them out, so the loot log is the only record of them.
 *
 * Nothing the sessions hold is taken from here. An item in the input's own output table is the tracker's (transmuting
 * into Alchemy Essence), and so is one that a run of the same item over the same time has in its results. An input
 * whose table is not known gives nothing: a missing side drop stays in the residual, a doubled one would not.
 *
 * @param {Array<Object>} entries - Loot log entries, of any action
 * @param {Array<Object>} sessions - Stored alchemy sessions, each with its `kind`
 * @param {Function} outputsOf - `(itemHrid, kind) => Array<string>|null`, the input's own output table
 * @returns {Array<{kind: string, start: number, end: number, drops: Object<string, number>}>} One per action
 */
export function alchemySideDrops(entries, sessions, outputsOf) {
    const runs = new Map();
    for (const entry of entries || []) {
        const kind = getAlchemyTypeFromActionHrid(entry?.actionHrid);
        const start = Date.parse(entry?.startTime);
        const { itemHrid: input } = parseItemHash(entry?.primaryItemHash);
        const table = kind && kind !== 'unrefine' && input ? outputsOf(input, kind) : null;
        if (!table || !Number.isFinite(start)) continue;
        const ended = Date.parse(entry.endTime);
        const end = Number.isFinite(ended) && ended > start ? ended : start;
        // Two copies of one action are one action: the one further along
        const id = `${entry.actionHrid}|${entry.startTime}`;
        if (runs.get(id)?.end >= end) continue;

        const held = new Set(table);
        for (const session of sessions || []) {
            const from = num(session?.startTime);
            if (session?.kind !== kind || session.inputItemHrid !== input || !from) continue;
            if (from > end || sessionSpanEnd(session, from) < start) continue;
            for (const itemHrid of Object.keys(session.results || {})) held.add(itemHrid);
        }
        const drops = {};
        for (const [key, count] of Object.entries(entry.drops || {})) {
            const { itemHrid } = splitDropKey(key);
            if (!ALCHEMY_BONUS_DROPS.has(itemHrid) || held.has(itemHrid) || !(num(count) > 0)) continue;
            drops[itemHrid] = (drops[itemHrid] || 0) + num(count);
        }
        runs.set(id, { kind, start, end, drops });
    }
    return [...runs.values()].filter((run) => Object.keys(run.drops).length > 0);
}

/**
 * One offline stretch of an alchemy run as a session of its own, to be valued by the same rule.
 * @param {Object} session - The run
 * @param {Object} gap - One of its `offlineGaps`
 * @returns {Object}
 */
function alchemyGapSession(session, gap) {
    return {
        kind: session.kind,
        inputItemHrid: session.inputItemHrid,
        enhancementLevel: session.enhancementLevel,
        bulkMultiplier: session.bulkMultiplier,
        totalAttempts: num(gap.totalAttempts),
        totalCoinsEarned: num(gap.totalCoinsEarned),
        results: gap.results || {},
        catalystsUsed: gap.catalystsUsed || {},
    };
}

/**
 * Spread what a run made outside its recorded offline stretches over the days it ran outside them.
 *
 * An offline window the run has no record of (an older build resumed it) still takes its share by time.
 * @param {number} value - The run's net without the gaps
 * @param {number} from - Its start, epoch ms
 * @param {number} to - Its end, epoch ms
 * @param {Array<Object>} gaps - The recorded stretches, already taken off `value`
 * @param {Array<Array<number>>} offline - `[from, to]` offline windows
 * @param {Function} onDay - `(dayId, value)`
 */
function spreadAroundGaps(value, from, to, gaps, offline, onDay) {
    if (gaps.length === 0) return spreadOnline(value, from, to, offline, onDay);
    const length = onlinePieces(
        from,
        to,
        gaps.map((gap) => [gap.from, gap.to])
    ).reduce((sum, [start, end]) => sum + (end - start), 0);
    // Nothing but gaps: what is left belongs to the moment the run began
    if (!(length > 0)) return onDay(localDayId(from), value);
    return spreadOnline(value * ((to - from) / length), from, to, offline, onDay);
}

/**
 * How the offline row counted a gap's level change.
 *
 * Read from the login's own record: its figure is kept as it was, while a level can gain or lose its price
 * since, and that row's prices are the profit mode's sides, not net worth's. A login recorded without the
 * levels is read at today's prices.
 * @param {Object} gap - From {@link bookedOfflineGaps}
 * @param {Function} value - `(level) => number|null`
 * @returns {{cut: boolean, move: number}} `cut`: the run can be cut here, both sides valued. `move`: else, the
 *   coins that row holds for the level change (0 when it left the change out)
 */
function offlineMove(gap, value) {
    const valued = value(gap.startLevel) !== null && value(gap.endLevel) !== null;
    const { [gap.startLevel]: from, [gap.endLevel]: to } = gap.counted || {};
    if (gap.startLevel === gap.endLevel || (from === undefined && to === undefined)) return { cut: valued, move: 0 };
    if (from === null || to === null) return { cut: false, move: 0 };
    return { cut: valued, move: Number.isFinite(from) && Number.isFinite(to) ? to - from : 0 };
}

/**
 * The offline gaps of an enhancement session that the offline row holds whole, in the order they happened.
 *
 * That row values the login's own item changes, which are the attempts' materials and the item's level
 * change, so the enhancement row must not count them again. A gap whose window that row does not hold is
 * left out here, and stays with the session. Two devices' copies of a session can overlap in attempts, the
 * later one having last seen the run before the other's login: together they cover the union, so the later gap
 * begins where the earlier ended, and one that reaches no further is the same gap again.
 * @param {Object} session - A stored enhancement session
 * @param {Map<string, Object>} offlineLogins - From {@link offlineLoginsOf}
 * @returns {Array<Object>} The gaps, each with `counted`: what the offline row counted this item's levels at,
 *   undefined when that was not kept
 */
function bookedOfflineGaps(session, offlineLogins) {
    const kept = [];
    const gaps = getOfflineGaps(session)
        .filter((gap) => offlineLogins.has(`${gap?.from}|${gap?.to}`))
        .map((gap) => ({ ...gap, counted: offlineLogins.get(`${gap.from}|${gap.to}`)[session.itemHrid] }));
    for (const gap of gaps.sort((a, b) => a.leg - b.leg || a.count - b.count)) {
        const before = kept.at(-1);
        if (before?.leg !== gap.leg || gap.startCount >= before.count) {
            kept.push(gap);
        } else if (gap.count > before.count) {
            // A level read off the login is the one it left at, after the earlier gap; one last seen before is not
            kept.push({ ...gap, startLevel: gap.levelKnown ? gap.startLevel : before.endLevel });
        }
    }
    return kept;
}

/**
 * A pricer for one session's item by level: the market, then the cost basis, else null.
 * @param {Object} session - A stored enhancement session
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @param {Function} basisPrice - Deeper cost-basis lookup
 * @returns {Function} `(level) => number|null`
 */
function levelPricer(session, price, basisPrice) {
    return (level) => {
        let v = price(session.itemHrid, level);
        if (!Number.isFinite(v)) v = basisPrice(session.itemHrid, level);
        return Number.isFinite(v) ? v : null;
    };
}

/**
 * The offline level changes of a session's item that the offline row holds and the session has no gap for:
 * logins the tracker never saw (switched off, or its page not started). A run still going across one took the
 * change in without knowing, so what the row counted comes off the run ({@link offlineMove}).
 *
 * Only between the first and last thing seen of a stretch: past its last recorded attempt the change is not
 * in the run. Told by the middle of the absence, since the login's times are the server's clock and the
 * stretch's this device's. A gap whose level before is only the last one seen reaches back over the logins
 * before it already.
 * @param {Object} session - A stored enhancement session
 * @param {Array<Object>} stretches - `{ start, end, open }`; `open` marks the one still open
 * @param {Map<string, Object>} offlineLogins - From {@link offlineLoginsOf}
 * @param {Array<Object>} booked - From {@link bookedOfflineGaps}
 * @returns {Array<Object>} As gaps: `{ leg, from, to, startLevel, endLevel, charged, counted }`
 */
function missedOfflineMoves(session, stretches, offlineLogins, booked) {
    const recorded = getOfflineGaps(session);
    const seen = new Set(recorded.map((gap) => `${gap?.from}|${gap?.to}`));
    const moves = [];
    for (const [key, items] of offlineLogins) {
        const counted = items[session.itemHrid];
        if (!Number.isFinite(counted?.from) || !Number.isFinite(counted.to) || seen.has(key)) continue;
        const [from, to] = key.split('|').map(Number);
        const middle = (from + to) / 2;
        const stretch = stretches.find(({ start, end, open }) => {
            const gaps = booked.length > 0 ? recorded.filter((gap) => gap?.leg === start) : [];
            // Not the time it was closed: a run that ended while nobody watched is closed later than it was seen
            const lastSeen = open ? Math.max(num(session.lastAttempt?.timestamp), num(session.lastUpdateTime)) : end;
            return middle > start && middle < Math.max(lastSeen, ...gaps.map((gap) => gap.from));
        });
        if (!stretch) continue;
        const covered = booked.some(
            (gap) => gap.leg === stretch.start && !gap.levelKnown && middle > gap.end && middle < gap.from
        );
        if (covered) continue;
        moves.push({
            leg: stretch.start,
            from,
            to,
            startLevel: counted.from,
            endLevel: counted.to,
            charged: 0,
            counted,
        });
    }
    return moves;
}

/**
 * The stretches of a session, with the open one marked, for {@link missedOfflineMoves}.
 * @param {Object} session - A stored enhancement session
 * @param {number} start - The session's start, epoch ms
 * @returns {Array<{start: number, end: number, open: boolean}>}
 */
function stretchesOf(session, start) {
    const past = Array.isArray(session?.pastActiveSpans) ? session.pastActiveSpans : [];
    const segmentStart = num(session.segmentStartTime) || start;
    return [
        ...past.map((span) => ({ start: num(span?.start), end: num(span?.end), open: false })),
        { start: segmentStart, end: sessionSpanEnd(session, segmentStart), open: true },
    ];
}

/**
 * What a session's offline gaps put into its single-span net that the offline row holds: their level
 * changes less what the session was charged for them. For a session whose old stretches carry no levels,
 * which cannot be cut into legs.
 * @param {Array<Object>} gaps - From {@link bookedOfflineGaps}
 * @param {Function} value - `(level) => number|null`
 * @returns {number} Coins
 */
function offlineGapNet(gaps, value) {
    return gaps.reduce((sum, gap) => {
        const { cut, move } = offlineMove(gap, value);
        return sum + (cut ? value(gap.endLevel) - value(gap.startLevel) : move) - gap.charged;
    }, 0);
}

/**
 * Cut a leg at the offline gaps in it, so what it gained and spent offline is in none of its parts.
 *
 * A gap at a level with no value is not cut out: cutting there would leave a run unvalued that its own two
 * ends can value. What the session was charged for that gap comes off, and so does what the offline row holds
 * for the level change, when it counted one ({@link offlineMove}).
 * @param {Object} leg - `{ start, end, startLevel, endLevel, cost }`
 * @param {Array<Object>} gaps - From {@link bookedOfflineGaps}
 * @param {Function} value - `(level) => number|null`
 * @param {Array<Object>} [missed] - From {@link missedOfflineMoves}. What the leg had spent by then is not known,
 *   so it is not cut there: the change comes off the part it fell in
 * @returns {Array<Object>} The legs on each side of every gap, or the leg itself
 */
function cutAtOfflineGaps(leg, gaps, value, missed = []) {
    const parts = [];
    let open = { ...leg };
    // The leg's spend already in a finished part or left to the offline row
    let settled = 0;
    let waiting = missed.filter((move) => move.leg === leg.start);
    // The changes up to a point come off the part that ends there
    const takeMissed = (until) => {
        const net = offlineGapNet(
            waiting.filter((move) => move.to <= until),
            value
        );
        waiting = waiting.filter((move) => move.to > until);
        return net;
    };
    for (const gap of gaps) {
        if (gap.leg !== leg.start) continue;
        const { cut, move } = offlineMove(gap, value);
        // Another device's copy can have seen less spent by its gap than an earlier part already holds
        const spent = Math.max(gap.spent, settled);
        if (!cut) {
            settled += gap.charged - move;
            continue;
        }
        parts.push({
            start: open.start,
            end: Math.max(open.start, gap.end),
            startLevel: open.startLevel,
            endLevel: gap.startLevel,
            cost: spent - settled + takeMissed(gap.from),
        });
        settled = spent + gap.charged;
        open = { ...leg, start: gap.start, end: Math.max(gap.start, leg.end), startLevel: gap.endLevel };
    }
    return [...parts, { ...open, cost: leg.cost - settled + takeMissed(Infinity) }];
}

/**
 * What a resumed or merged enhancement session added to the account, leg by leg, on the days
 * each leg ran.
 *
 * Each closed stretch in `pastActiveSpans` keeps its own start and end level and its own spend,
 * so it is valued on its own and booked to its own days; the open stretch is the rest (from the
 * level and spend it began at to where the session stands now). Sharing one net out over every
 * stretch by duration rewrote days already shown — a cheap new leg took on an old leg's loss, and
 * a resume's empty stretch pulled new spending back onto the old days. A session without legs on
 * its stretches (never resumed or merged, or stored before they were kept) gets null and stays
 * on the single-span reading. So does one leg with an offline gap in it: the leg is cut there, and what
 * happened in the gap is left to the offline row ({@link cutAtOfflineGaps}).
 *
 * @param {Object} session - A stored enhancement session
 * @param {number} start - The session's start, epoch ms
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @param {Function} [basisPrice] - Deeper cost-basis lookup, tried where the market is silent
 * A leg whose item cannot be priced at one of its levels is left out on its own; the legs that
 * can be valued are still booked, so a merge never erases history that was valued before it.
 * @param {Map<string, Object>} [offlineLogins] - The logins the offline row holds, from {@link offlineLoginsOf}
 *
 * @returns {{entries: Array<{day: string, amount: number}>, pricedLegs: number, unpricedLegs: number,
 *   unpricedDays: Array<string>}|null} Per-day amounts of the valued legs, how many legs were and
 *   were not valued, and the days the unvalued ones ran on (null: no legs)
 */
export function enhancementLegNets(session, start, price, basisPrice = price, offlineLogins = new Map()) {
    // The flag is the session's, not a leg's: which leg consumed the unpriced input is not recorded, so
    // no leg's spend can be trusted and the whole session is left to the single-span reading, which
    // reports it unvalued
    if (sessionHasUnpricedInput(session)) return null;
    const past = Array.isArray(session?.pastActiveSpans) ? session.pastActiveSpans : [];
    const gaps = bookedOfflineGaps(session, offlineLogins);
    const missed = missedOfflineMoves(session, stretchesOf(session, start), offlineLogins, gaps);
    if (
        (past.length === 0 && gaps.length === 0 && missed.length === 0) ||
        !past.every(spanHasLeg) ||
        !session?.itemHrid
    )
        return null;

    const value = levelPricer(session, price, basisPrice);
    const segmentStart = num(session.segmentStartTime) || start;
    const legs = [
        ...past.map((span) => ({ ...span, end: Math.max(span.start, num(span.end)) })),
        {
            start: segmentStart,
            end: sessionSpanEnd(session, segmentStart),
            startLevel: Number.isFinite(session.segmentStartLevel)
                ? session.segmentStartLevel
                : num(session.startLevel),
            endLevel: num((gaps.length > 0 ? standingLevel(session) : session.currentLevel) ?? session.startLevel),
            cost: num(session.totalCost) - num(session.segmentStartCost),
        },
    ].flatMap((leg) => cutAtOfflineGaps(leg, gaps, value, missed));

    const entries = [];
    const unpricedDays = new Set();
    let pricedLegs = 0;
    let unpricedLegs = 0;
    for (const leg of legs) {
        const shares = daySharesOfSpan(leg.start, leg.end);
        const from = value(leg.startLevel);
        const to = value(leg.endLevel);
        if (from === null || to === null) {
            unpricedLegs += 1;
            for (const { day } of shares) unpricedDays.add(day);
            continue;
        }
        pricedLegs += 1;
        const net = to - from - leg.cost;
        for (const { day, share } of shares) entries.push({ day, amount: net * share });
    }
    return { entries, pricedLegs, unpricedLegs, unpricedDays: [...unpricedDays] };
}

/**
 * What your own filled orders did to net worth, and the tax they paid, per local day.
 *
 * Every row here prices at today's market, and so does this: a fill is an
 * exchange of coins for items (or items for coins), and the net worth moved by
 * the difference between the coins and what net worth carries the items at.
 *
 * - a **buy** adds `value × quantity − coins paid`: buying under the valuation
 *   is a gain the day it fills, buying at an ask above it a loss;
 * - a **sell** adds `gross − value × quantity`, and its tax goes to the tax row,
 *   so the two lines sum to the coins that landed less the items that left.
 *
 * Both sides are counted on the day they fill, whether or not the other side
 * was ever recorded, which is what keeps this in step with the rows that consume
 * or produce the same items at the same valuation: an input bought and crafted
 * away counts its buy gap here and its valuation in the production row, and the
 * two sum to what the account actually paid.
 *
 * A fill whose item net worth cannot value is left out of the figure and
 * counted; its tax is real coins either way and still counts.
 *
 * @param {Array<Object>} fills - Trade ledger fill records, any order
 * @param {number} marketTax - Sell tax rate, e.g. MARKET_TAX
 * @param {Function} [value] - `(itemHrid, enhancementLevel) => number|null`, what net
 *   worth carries one unit at
 * @returns {Object<string, {value: number, tax: number, unpriced: number}>} Keyed by day id
 */
export function marketplaceByDay(fills, marketTax, value = () => null) {
    const byDay = {};
    const dayFor = (t) => {
        const id = localDayId(t);
        if (!byDay[id]) byDay[id] = { value: 0, tax: 0, unpriced: 0 };
        return byDay[id];
    };

    for (const fill of Array.isArray(fills) ? fills : []) {
        if (!fill?.itemHrid || (fill.side !== 'buy' && fill.side !== 'sell')) continue;
        const quantity = num(fill.quantity);
        if (quantity <= 0) continue;

        const day = dayFor(fill.t);
        const unit = value(fill.itemHrid, num(fill.enhancementLevel));
        const held = Number.isFinite(unit) ? unit * quantity : null;

        if (fill.side === 'buy') {
            if (held === null) day.unpriced += 1;
            else day.value += held - num(fill.coins);
            continue;
        }

        // `coins` on a sell is already net of tax; the gross is what the
        // listing was worth before the market took its cut
        const gross = num(fill.price) * quantity;
        day.tax += Math.max(0, gross - num(fill.coins)) || gross * num(marketTax);
        if (held === null) day.unpriced += 1;
        else day.value += gross - held;
    }

    return byDay;
}

/** How far back a trade looks for a price, or a sale for the units it sold. As far as `prices` go before a window */
const PRICE_REACH_MS = 7 * 24 * 3600_000;

/**
 * What the marketplace row holds of price changes after its trades, by the day of the trade.
 *
 * The row values both sides of a trade at today's price, so whatever the price did between the trade and now is in it: a
 * rise makes a buy look better than it was, and a sale worse. This is that difference, from what the hourly readings
 * valued the item at around the trade (`networth-repriced.js`), so that the row without it is what the trade itself
 * brought. It does not depend on the window: the days of one add up to it.
 *
 * What the item was worth at a trade:
 * - for a buy, its price before its next recorded move, since what was bought was held from then on; for a sale, its
 *   price after its last one, since what was sold was held until then. The two differ where none was held in between;
 * - for units bought and sold with no move in between, the same price on both sides, whatever it was;
 * - for a trade between two readings that differ, the later one's. On which side of the trade the price moved is not
 *   known, so the whole move counts as `unsure`.
 *
 * Only the day's largest movers are recorded by name. Where a trade cannot be followed to a recorded price because a day
 * in between did not have the item in its list, has no record or lacks the price before the move, the difference
 * between the nearest prices on both sides is `unsure` as well, and with only one of them its coins are `unseen`.
 * @param {Array<Object>} fills - Trade ledger fill records, any order, from before the window too
 * @param {Array<Object>} prices - `prices` of `repricedInWindow`
 * @param {Function} value - `(itemHrid, enhancementLevel) => number|null`, as the marketplace row uses
 * @param {number} from - Window start, epoch ms
 * @returns {Map<string, {coins: number, unsure: number, unsureMoves: number, unseen: number, traded: number}>} Day id →
 *   the difference, how far it can be off, how far what prices did can be off for the same trades, and the coins of the
 *   trades that could not be followed and of all
 */
export function tradeCorrections(fills, prices, value, from) {
    const byDay = new Map();
    if (!prices?.length || !Array.isArray(fills)) return byDay;

    const stepsOf = new Map();
    // Stretches that do not say what an item did unless it is among their `keys`
    const blind = [{ from: -Infinity, through: prices[0].from, keys: new Set() }];
    for (const [i, record] of prices.entries()) {
        const keys = new Set();
        for (const { hrid, level, steps } of record.items) {
            const key = `${hrid}|${level}`;
            keys.add(key);
            if (!stepsOf.has(key)) stepsOf.set(key, []);
            stepsOf.get(key).push(...steps.filter((step) => step.oldPrice !== step.newPrice));
        }
        if (!record.whole) blind.push({ from: record.from, through: record.through, keys });
        const next = prices[i + 1];
        if (next && next.from > record.through + 60_000) {
            blind.push({ from: record.through, through: next.from, keys: new Set() });
        }
    }

    const tradesOf = new Map();
    for (const fill of fills) {
        if (!fill?.itemHrid || !(num(fill.quantity) > 0) || !(fill.t >= from - PRICE_REACH_MS)) continue;
        if (fill.side !== 'buy' && fill.side !== 'sell') continue;
        const key = `${fill.itemHrid}|${num(fill.enhancementLevel)}`;
        if (!tradesOf.has(key)) tradesOf.set(key, []);
        tradesOf.get(key).push(fill);
    }

    const add = (t, amounts) => {
        const day = localDayId(t);
        if (!byDay.has(day)) byDay.set(day, { coins: 0, unsure: 0, unsureMoves: 0, unseen: 0, traded: 0 });
        for (const [key, amount] of Object.entries(amounts)) byDay.get(day)[key] += amount;
    };
    for (const [key, trades] of tradesOf) {
        const today = value(trades[0].itemHrid, num(trades[0].enhancementLevel));
        if (!Number.isFinite(today)) continue;
        const isBlind = (start, end) =>
            blind.some((stretch) => stretch.from < end && stretch.through > start && !stretch.keys.has(key));
        for (const { before, across, after, lots } of betweenSteps(trades, stepsOf.get(key) || [])) {
            for (const { bought, sold, quantity, price } of lots) {
                const t = sold ?? bought;
                add(t, { traded: quantity * price });
                const book = (worth) => {
                    if (bought !== null) add(bought, { coins: quantity * (today - worth) });
                    if (sold !== null) add(sold, { coins: -quantity * (today - worth) });
                };
                if (across) {
                    const move = quantity * Math.abs(across.newPrice - across.oldPrice);
                    book(across.newPrice);
                    add(t, { unsure: move, unsureMoves: move });
                    continue;
                }
                // A record can hold a move without the price before it
                const later = after
                    ? {
                          price: after.oldPrice ?? after.newPrice,
                          isBlind: after.oldPrice === null || isBlind(t, after.from),
                      }
                    : { price: today, isBlind: isBlind(t, Infinity) };
                const isNear = before && t - before.through <= PRICE_REACH_MS;
                const earlier = isNear ? { price: before.newPrice, isBlind: isBlind(before.through, t) } : null;
                const known = (sold === null ? [later, earlier] : [earlier, later]).filter(Boolean);
                const best = known.find((side) => !side.isBlind) || known[0];
                book(best.price);
                if (!best.isBlind || (bought !== null && sold !== null)) continue;
                if (earlier) add(t, { unsure: quantity * Math.abs(later.price - earlier.price) });
                else add(t, { unseen: quantity * price });
            }
        }
    }
    for (const entry of byDay.values()) entry.coins = Math.round(entry.coins) || 0;
    return byDay;
}

/**
 * One item's trades by where they lie among the moves of its price: between two of them, or inside one. In each, a sale
 * takes the latest units bought there before it, and the rest of the buys and sales stand alone.
 * @param {Array<Object>} trades - Its fills, any order
 * @param {Array<Object>} steps - The moves, oldest first
 * @returns {Array<{before: Object|undefined, across: Object|null, after: Object|undefined, lots: Array<{bought:
 *   number|null, sold: number|null, quantity: number, price: number}>}>}
 */
function betweenSteps(trades, steps) {
    const groups = [];
    let index = 0;
    for (const { t, side, quantity, price } of [...trades].sort((x, y) => x.t - y.t)) {
        while (index < steps.length && steps[index].through <= t) index += 1;
        const across = steps[index]?.from < t ? steps[index] : null;
        let group = groups.at(-1);
        if (group?.index !== index || group.across !== across) {
            group = { index, before: steps[index - 1], across, after: steps[index], lots: [], held: [] };
            groups.push(group);
        }
        const lot = { bought: null, sold: null, quantity: num(quantity), price: num(price) };
        if (side === 'buy') {
            group.held.push({ ...lot, bought: t });
            continue;
        }
        while (lot.quantity > 0 && group.held.length > 0 && t - group.held.at(-1).bought <= PRICE_REACH_MS) {
            const held = group.held.at(-1);
            const taken = Math.min(lot.quantity, held.quantity);
            group.lots.push({ ...held, sold: t, quantity: taken });
            lot.quantity -= taken;
            held.quantity -= taken;
            if (!(held.quantity > 0)) group.held.pop();
        }
        if (lot.quantity > 0) group.lots.push({ ...lot, sold: t });
    }
    return groups.map(({ before, across, after, lots, held }) => ({ before, across, after, lots: [...lots, ...held] }));
}

/**
 * A measured change as parts that add up to it: `net = earned + moved - overlap + settingChange + own + apart +
 * notExplained`.
 *
 * Where no price record covers any of the stretch, `moved` is null, never 0, and what prices did is in `notExplained`.
 * @param {Object} measured - The change and what is known of it
 * @param {number} measured.net - The measured change
 * @param {number} measured.earned - What the source rows add up to
 * @param {number} measured.settingChange - The step of the net worth settings
 * @param {Object|null} [measured.repriced] - One day, or the totals, of `repricedInWindow`; used only when its split is
 *   of this same change
 * @param {number} [measured.overlap] - What `earned` holds of price changes after a trade, see {@link tradeCorrections}.
 *   It is in there whether or not a record covers this stretch, because the price may have moved after it
 * @param {number} [measured.unsure] - How many coins `overlap` can be off by
 * @param {number} [measured.unsureMoves] - How many coins `moved` can be off by, for units traded as a price moved
 * @param {boolean} [measured.unseen] - Whether most of what was traded could not be followed to a price of its time
 * @returns {{net: number, earned: number, moved: number|null, overlap: number, unsure: number, unsureMoves: number,
 *   unseen: boolean, settingChange: number, own: number, apart: number, notExplained: number, exact: boolean}}
 */
export function changeParts({
    net,
    earned,
    settingChange,
    repriced = null,
    overlap = 0,
    unsure = 0,
    unsureMoves = 0,
    unseen = false,
}) {
    const recorded = repriced?.split && Math.abs(repriced.split.net - net) < 1 ? repriced : null;
    const moved = recorded ? recorded.repriced : null;
    const own = recorded?.own || 0;
    const apart = recorded?.apart || 0;
    return {
        net,
        earned,
        moved,
        overlap,
        unsure,
        unsureMoves,
        unseen,
        settingChange,
        own,
        apart,
        notExplained: net - earned - (moved ?? 0) + overlap - settingChange - own - apart,
        exact: recorded?.split.exact === true,
    };
}

/**
 * The net worth measured at the end of each day in a window.
 *
 * The last snapshot of a day is that day's closing figure, and a day's delta is
 * its close against the previous day's. A day with no snapshot at all — the
 * player did not log in — has no close, and the next day that does have one
 * carries the whole gap rather than the gap being invented for the silent day.
 *
 * @param {Array<Object>} series - Net worth snapshots `{t, total}`, any order
 * @returns {Object<string, number>} day id → closing total
 */
export function dailyCloses(series) {
    const closes = {};
    for (const [day, snapshot] of Object.entries(dailyCloseSnapshots(series))) closes[day] = snapshot.total;
    return closes;
}

/**
 * The whole closing snapshot of each day, not just its total.
 *
 * The category decomposition needs the per-asset fields beside the total, and
 * they only mean anything when they come off the same snapshot the total does.
 *
 * @param {Array<Object>} series - Net worth snapshots `{t, total, ...}`, any order
 * @returns {Object<string, Object>} day id → the day's last snapshot
 */
export function dailyCloseSnapshots(series) {
    const closes = {};
    const seen = {};
    for (const point of Array.isArray(series) ? series : []) {
        if (!point || !Number.isFinite(point.t) || !Number.isFinite(point.total)) continue;
        const id = localDayId(point.t);
        if (seen[id] !== undefined && seen[id] > point.t) continue;
        seen[id] = point.t;
        closes[id] = point;
    }
    return closes;
}

/**
 * Which snapshot fields make up each of the three things a residual can be.
 *
 * `inventory` holds the coins that `gold` states on its own, so {@link categoryBreakdown} takes them out of `items`.
 *
 * `guildShrines` is deliberately optional even on a current snapshot — the
 * tracker writes it only when the calculator actually costed the shrines — so a
 * group is read field by field rather than all-or-nothing.
 */
export const CATEGORY_FIELDS = {
    gold: ['gold'],
    items: ['inventory', 'equipment', 'listings'],
    fixed: ['house', 'abilities', 'guildShrines'],
};

/** The three category keys, in the order the panel says them */
export const CATEGORY_KEYS = ['gold', 'items', 'fixed'];

/**
 * One category's change between two closes, or null when it cannot be measured.
 *
 * Three states per field, and they are not the same thing:
 *
 * - in **both** closes — a real delta, and it counts;
 * - in **neither** — the account has never recorded it (an account with no
 *   guild shrines, a build before the field existed), so it is skipped rather
 *   than counted as a zero that did not move;
 * - in **exactly one** — the record itself is discontinuous across this pair,
 *   and any number built on it would be the missing side reported as a gain or
 *   a loss. The whole group is null.
 *
 * A group whose every field is absent from both closes is null too: nothing was
 * measured, and zero would be a claim that nothing moved.
 *
 * @param {Object} open - The earlier close
 * @param {Object} close - The later close
 * @param {Array<string>} fields - The snapshot fields in this category
 * @returns {number|null} Coins, or null when unmeasurable
 */
export function categoryDelta(open, close, fields) {
    if (!open || !close) return null;
    let total = 0;
    let measured = 0;
    for (const field of fields) {
        const before = open[field];
        const after = close[field];
        const hasBefore = Number.isFinite(before);
        const hasAfter = Number.isFinite(after);
        if (hasBefore !== hasAfter) return null;
        if (!hasBefore) continue;
        total += after - before;
        measured += 1;
    }
    return measured > 0 ? total : null;
}

/**
 * What the day's measured change was made of, by asset category.
 *
 * The residual is a single grey number and it hides the one distinction that
 * matters most: a residual that is entirely `items` is the market repricing
 * stock that never moved, and a residual that is entirely `gold` is coins
 * arriving from something nothing here records. The sources are deliberately
 * NOT subtracted from these — a marketplace fill moves gold and items at once,
 * production consumes items to make items, and any split of them across the
 * three would be an invention. These are the raw category deltas, reported
 * beside the residual rather than instead of it.
 *
 * The coins are part of `inventory` as well as `gold`, so `items` is its fields less the coins' own change. When the
 * coins cannot be measured, `items` cannot be told from them and is null too.
 *
 * `sum` is the three added up, which is the non-excluded net worth: `total`
 * also carries whatever the user excluded from their net worth, so the two can
 * differ and the panel says by how much rather than pretending they balance.
 *
 * @param {Object|null} open - The earlier close snapshot
 * @param {Object|null} close - The later close snapshot
 * @returns {{gold: number|null, items: number|null, fixed: number|null,
 *   sum: number|null, total: number|null}|null} The breakdown, or null with no pair
 */
export function categoryBreakdown(open, close) {
    if (!open || !close) return null;

    const breakdown = { gold: null, items: null, fixed: null, sum: null, total: null };
    for (const key of CATEGORY_KEYS) breakdown[key] = categoryDelta(open, close, CATEGORY_FIELDS[key]);
    if (breakdown.items !== null) breakdown.items = breakdown.gold === null ? null : breakdown.items - breakdown.gold;
    const values = CATEGORY_KEYS.map((key) => breakdown[key]);
    breakdown.sum = values.includes(null) ? null : values.reduce((sum, value) => sum + value, 0);
    if (Number.isFinite(open.total) && Number.isFinite(close.total)) breakdown.total = close.total - open.total;
    return breakdown;
}

/**
 * Coins keep their face value forever, so they cannot revalue.
 * @param {string} key - A detail snapshot key
 * @returns {boolean} True when the key is a tradeable item holding
 */
function isPriceableDetailKey(key) {
    const id = String(key || '');
    if (id.startsWith('/items/coin:')) return false;
    // Only genuine `itemHrid:enhancementLevel` holdings. `house:`, `ability:`,
    // `abilitybook:` and `listing:` entries move with the market too (a room is
    // its materials, an ability its books), but each packs several things into
    // one value, and value/count on those is not a unit price
    return id.startsWith('/items/');
}

/**
 * How much of the recent window's change was the market repricing what was
 * already owned.
 *
 * The panel's standing caveat is that everything is priced at today's market and
 * so it cannot see price drift. For the span the item-level detail snapshots
 * cover — about a day — it can: each snapshot records `value` and `count` per
 * holding AT THE TIME IT WAS TAKEN, so `value / count` is that holding's unit
 * price then, and the same item's price now is the other end of the same line.
 *
 * Only stock held THROUGH the window is counted: `min(countThen, countNow)`
 * shares. Anything bought or sold inside it changed hands at prices this has no
 * record of, and counting the extra shares would mix a trade into a price
 * figure. An item that appeared or disappeared entirely contributes nothing.
 *
 * @param {Array<Object>} snapshots - Detail snapshots `{t, items: {key: {count, value}}}`
 * @returns {{from: number, to: number, hours: number, value: number, heldItems: number,
 *   movedItems: number}|null} The estimate, or null when there is no pair to measure
 */
export function marketMovement(snapshots) {
    const usable = (Array.isArray(snapshots) ? snapshots : [])
        .filter((snapshot) => snapshot && Number.isFinite(snapshot.t) && snapshot.items)
        .sort((a, b) => a.t - b.t);
    if (usable.length < 2) return null;

    const then = usable[0];
    const now = usable[usable.length - 1];
    if (!(now.t > then.t)) return null;

    let value = 0;
    let heldItems = 0;
    let movedItems = 0;

    for (const [key, before] of Object.entries(then.items)) {
        if (!isPriceableDetailKey(key)) continue;
        const after = now.items[key];
        if (!after) continue;

        const countThen = num(before.count);
        const countNow = num(after.count);
        if (!(countThen > 0) || !(countNow > 0)) continue;

        const priceThen = num(before.value) / countThen;
        const priceNow = num(after.value) / countNow;
        if (!Number.isFinite(priceThen) || !Number.isFinite(priceNow)) continue;

        heldItems += 1;
        const move = Math.min(countThen, countNow) * (priceNow - priceThen);
        if (move !== 0) movedItems += 1;
        value += move;
    }

    return {
        from: then.t,
        to: now.t,
        hours: (now.t - then.t) / (60 * 60 * 1000),
        value,
        heldItems,
        movedItems,
    };
}

/**
 * What a day of chest opening did to the account.
 *
 * An unopened chest is already carried in net worth, so opening it exchanges one valuation for another and the
 * only thing that moves is the gap between them: the loot, less what net worth carried the chest at, less what it
 * carried the spent chest key at. A dungeon chest valued on its contents is carried net of its key, so its own
 * figure already says so and the key still in the bag comes off here once.
 *
 * What net worth carried is taken as it was, also when it is a minimum (a content with no price) or 0 (a key
 * dearer than the contents): anything else would show a gain or loss net worth never had. An opening resting on a
 * minimum is counted, so the row can be marked an estimate.
 *
 * A chest nothing can value cannot be netted against anything, so the whole opening is left out and counted rather
 * than reported as pure gross income. A gained item with no price is counted too, and the day's figure is short by
 * it. A key nothing can price is counted, and the opening is kept without it.
 *
 * @param {Object} row - A recorder row `{d, openings: {chestHrid: {count, gained}}}`
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`, for the loot
 * @param {Function} [carriedAt] - `(itemHrid) => {value: number, partial: boolean}|null`, what net worth carries a
 *   chest or key at; defaults to `price`
 * @param {Function} [chestKeyOf] - `(chestHrid) => keyHrid|null`, the key a chest takes to open
 * @returns {{value: number, loot: number, worth: number, unpricedItems: number, unpricedChests: number,
 *   unpricedKeys: number, partlyPricedChests: number}} The day: what came out, what the chests and keys were worth,
 *   and `value`, the one less the other
 */
export function chestOpeningDayValue(row, price, carriedAt = wholePrices(price), chestKeyOf = () => null) {
    let cameOut = 0;
    let worth = 0;
    let unpricedItems = 0;
    let unpricedChests = 0;
    let unpricedKeys = 0;
    let partlyPricedChests = 0;

    for (const [chestHrid, entry] of Object.entries(row?.openings || {})) {
        const count = num(entry?.count);
        if (count <= 0) continue;

        const chest = carriedAt(chestHrid);
        if (!chest) {
            unpricedChests += count;
            continue;
        }

        let loot = 0;
        for (const [itemHrid, gained] of Object.entries(entry?.gained || {})) {
            const amount = num(gained);
            if (amount === 0) continue;
            const unit = itemHrid === COIN_HRID ? 1 : price(itemHrid, 0);
            if (!Number.isFinite(unit)) {
                unpricedItems += 1;
                continue;
            }
            loot += unit * amount;
        }

        const keyHrid = chestKeyOf(chestHrid);
        const key = keyHrid ? carriedAt(keyHrid) : null;
        if (keyHrid && !key) unpricedKeys += count;

        cameOut += loot;
        worth += (chest.value + (key?.value || 0)) * count;
        if (chest.partial || key?.partial) partlyPricedChests += count;
    }

    return {
        value: cameOut - worth,
        loot: cameOut,
        worth,
        unpricedItems,
        unpricedChests,
        unpricedKeys,
        partlyPricedChests,
    };
}

/**
 * The net worth settings changed between two readings whose effect cannot be told apart from the market: a pricing
 * side, a value source, the enhancement and cape rules. The switches whose step is known are in `settingChange`.
 * @param {Array<Object>} series - Net worth snapshots, markers and all
 * @param {number} fromT - Exclusive start
 * @param {number} toT - Inclusive end
 * @returns {Array<{day: string, text: string}>} The day each was first read, and what changed, oldest first
 */
export function repricingChanges(series, fromT, toT) {
    const shares = countedShares(series);
    return (series || [])
        .filter((point) => point?.marker && point.marker.small !== true && point.t > fromT && point.t <= toT)
        .sort((a, b) => a.t - b.t)
        .flatMap((point) => {
            const unseparated = shares.get(point.t)?.unseparated || [];
            const changes = (point.marker.changes || []).filter((change) => unseparated.includes(change.id));
            return changes.length > 0 ? [{ day: localDayId(point.t), text: describeChanges({ changes }) }] : [];
        });
}

/**
 * A plain pricer as a `carriedAt` lookup: every price it knows is whole.
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {Function} `(itemHrid) => {value: number, partial: boolean}|null`
 */
function wholePrices(price) {
    return (itemHrid) => {
        const value = price(itemHrid, 0);
        return Number.isFinite(value) ? { value, partial: false } : null;
    };
}

/**
 * What one claimed task paid, in coins.
 *
 * Coins at face value, tokens and item rewards at today's market — the same
 * convention every other row here uses. The reward payload is itemised on the
 * wire and recorded verbatim at the moment of the claim, so this is a
 * measurement and not an inference from an inventory diff.
 *
 * @param {Object} entry - A task completion record
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {number} Coins
 */
export function taskCompletionValue(entry, price) {
    if (!entry) return 0;
    let total = num(entry.coins);
    total += num(entry.tokens) * num(price('/items/task_token', 0));
    for (const item of entry.items || []) {
        if (!item?.itemHrid) continue;
        total += num(price(item.itemHrid, 0)) * num(item.count);
    }
    return total;
}

/**
 * The earliest timestamp in a list, or null when there is none.
 * @param {Array<*>} items - Anything
 * @param {Function} timeOf - `(item) => number|NaN`
 * @returns {number|null} Milliseconds since the epoch
 */
function earliest(items, timeOf) {
    let best = null;
    for (const item of Array.isArray(items) ? items : []) {
        const t = timeOf(item);
        if (!Number.isFinite(t)) continue;
        if (best === null || t < best) best = t;
    }
    return best;
}

/**
 * The earlier of two timestamps, either of which may be missing.
 * @param {number|null} a - Milliseconds, or null
 * @param {number|null} b - Milliseconds, or null
 * @returns {number|null} The earlier one, or whichever exists
 */
function earlierOf(a, b) {
    if (!Number.isFinite(a)) return Number.isFinite(b) ? b : null;
    if (!Number.isFinite(b)) return a;
    return Math.min(a, b);
}

/**
 * How far apart a loot log entry's start and a run's `combatStartTime` may be
 * and still be the same run. Both are the server's timestamp of the combat
 * action starting and normally agree exactly; the nearest start within this
 * wins, so two runs started close together cannot trade entries.
 */
export const SAME_RUN_SLACK_MS = 2 * 60 * 1000;

/** Which recording a tie is credited to, most direct first */
const RECORDING_RANK = { live: 0, log: 1, archive: 2 };

/**
 * A span with the offline windows taken out of it.
 * @param {number} from - Span start, epoch ms
 * @param {number} to - Span end, epoch ms
 * @param {Array<Array<number>>} offline - `[from, to]` windows
 * @returns {Array<Array<number>>} The online pieces, in order
 */
export function onlinePieces(from, to, offline) {
    let pieces = to > from ? [[from, to]] : [];
    for (const window of offline || []) {
        const [a, b] = Array.isArray(window) ? window : [];
        if (!(b > a)) continue;
        const next = [];
        for (const [start, end] of pieces) {
            if (b <= start || a >= end) {
                next.push([start, end]);
                continue;
            }
            if (a > start) next.push([start, a]);
            if (b < end) next.push([b, end]);
        }
        pieces = next;
    }
    return pieces;
}

/**
 * An offline session's id as its window's key, whatever precision its two times were written in.
 * @param {string} id - `lastOfflineTime|currentTimestamp`
 * @returns {string} `from|to`, epoch ms
 */
function offlineLoginKey(id) {
    return id
        .split('|')
        .map((time) => Date.parse(time))
        .join('|');
}

/**
 * The combat recorder's days with only the offline windows the offline row holds income for.
 *
 * Every other row leaves an offline window to the offline row. A window whose Welcome Back session never
 * reached that row (logins before the recorder read the one that opened the page, or a session nothing
 * could price) would be in neither, so its recordings keep it. A session is matched to its window by the
 * two login times in its id; a day whose offline income predates kept-apart sessions cannot say which
 * windows it holds, so all of that day's stay with it.
 *
 * @param {Array<Object>} combatLootDays - `combat-loot-recorder.js` rows
 * @param {Array<Object>} productionDays - `production-income-recorder.js` rows
 * @returns {Array<Object>} The rows; one that loses a window is a copy
 */
export function withBookedOfflineWindows(combatLootDays, productionDays) {
    const booked = new Set();
    const wholeDays = new Set();
    for (const row of productionDays || []) {
        const sessions = Object.entries(row?.offlineSessions || {});
        for (const [id] of sessions) {
            booked.add(offlineLoginKey(id));
        }
        const kept = sessions.reduce((sum, [, value]) => sum + num(value), 0);
        if (row?.d && Math.abs(num(row.offlineProfit) - kept) > 0.5) wholeDays.add(row.d);
    }
    return (combatLootDays || []).map((row) => {
        if (!Array.isArray(row?.offline)) return row;
        const offline = row.offline.filter((window) => wholeDays.has(row.d) || booked.has(window?.join?.('|')));
        return offline.length === row.offline.length ? row : { ...row, offline };
    });
}

/**
 * Spread a value across the days of a span by time, handing the part that fell
 * in an offline window to the offline row instead.
 *
 * The Welcome Back summary is the server's own item delta for the offline
 * period and the offline row counts it whole. A combat recording spanning that
 * period carries the same drops (and the same food) in its running total, so
 * its share inside the window goes to `onCeded` rather than `onDay`: counted
 * once, by the row that measured it.
 *
 * A zero-length span is its instant, whole.
 *
 * @param {number} value - What to spread
 * @param {number} from - Span start, epoch ms
 * @param {number} to - Span end, epoch ms
 * @param {Array<Array<number>>} offline - `[from, to]` offline windows
 * @param {Function} onDay - `(dayId, value)`, for the online share
 * @param {Function} [onCeded] - `(dayId, value)`, for the offline share
 */
export function spreadOnline(value, from, to, offline, onDay, onCeded = () => {}) {
    if (!Number.isFinite(value) || value === 0 || !Number.isFinite(from)) return;
    if (!(to > from)) {
        const offlineThen = (offline || []).some((window) => from >= window?.[0] && from < window?.[1]);
        (offlineThen ? onCeded : onDay)(localDayId(from), value);
        return;
    }

    const total = to - from;
    const pay = (start, end, sink) => {
        if (!(end > start)) return;
        const part = value * ((end - start) / total);
        for (const { day, share } of daySharesOfSpan(start, end)) sink(day, part * share);
    };
    let cursor = from;
    for (const [start, end] of onlinePieces(from, to, offline)) {
        pay(cursor, start, onCeded);
        pay(start, end, onDay);
        cursor = end;
    }
    pay(cursor, to, onCeded);
}

/**
 * What one combat run was worth on each day, from every recording of it.
 *
 * Each recording of a run — a battle feed reading, the archived snapshot, a
 * loot log entry — reads the SAME running total, counted from the same start.
 * So they are points on one rising curve, and the honest curve through them is
 * the most any of them had seen by each instant: a drop two recordings both saw
 * raises it once.
 *
 * Between two points the rise is spread by time — exact across a midnight the
 * feed watched, and the uniform estimate every session here uses across a
 * stretch nobody watched. A reading lower than the high point so far (a stale
 * loot log entry) raises nothing. One that ties it later moves the start of the
 * next rise up to it, because the total is then known not to have moved until
 * that instant.
 *
 * The run's total is therefore the most any one recording saw — never a sum of
 * two, and never more than the most complete of them.
 *
 * @param {number} start - The run's start, epoch ms
 * @param {Array<{t: number, value: number, kind: string}>} readings - The
 *   running total's worth at each instant, and which recording (`live`, `log`
 *   or `archive`) read it
 * @param {Array<Array<number>>} [offline] - Offline windows, left to the offline row
 * @returns {{days: Map<string, {value: number, live: number, log: number, archive: number}>,
 *   ceded: Map<string, number>, total: number}} What the run added each day and
 *   which recording raised it there; what fell in offline time; the run's total
 */
export function combatRunDayValues(start, readings, offline = []) {
    const points = (readings || [])
        .filter((reading) => reading && Number.isFinite(reading.t) && Number.isFinite(reading.value))
        .map((reading) => ({ ...reading, t: Math.max(reading.t, start) }))
        .sort(
            (a, b) => a.t - b.t || a.value - b.value || (RECORDING_RANK[a.kind] ?? 9) - (RECORDING_RANK[b.kind] ?? 9)
        );

    const days = new Map();
    const ceded = new Map();
    let high = 0;
    let since = start;
    for (const point of points) {
        // Two recordings of the same drops can add them in a different order
        const tolerance = 1e-9 * Math.max(1, high);
        if (point.value > high + tolerance) {
            const { kind } = point;
            spreadOnline(
                point.value - high,
                since,
                point.t,
                offline,
                (day, value) => {
                    const held = days.get(day) || { value: 0, live: 0, log: 0, archive: 0 };
                    held.value += value;
                    if (kind in RECORDING_RANK) held[kind] += value;
                    days.set(day, held);
                },
                (day, value) => ceded.set(day, (ceded.get(day) || 0) + value)
            );
            high = point.value;
            since = point.t;
        } else if (point.value >= high - tolerance) {
            since = point.t;
        }
    }
    return { days, ceded, total: high };
}

/**
 * What a battle feed reading's running total is worth.
 * @param {Object<string, number>} loot - Drop key → count
 * @param {Function} price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {{value: number, items: number}} Coins, and how many kinds of drop
 */
function lootCountsValue(loot, price) {
    let value = 0;
    let items = 0;
    for (const [key, count] of Object.entries(loot || {})) {
        const { itemHrid, enhancementLevel } = splitDropKey(key);
        if (!itemHrid) continue;
        items += 1;
        value += dropUnitValue(price, itemHrid, enhancementLevel) * num(count);
    }
    return { value, items };
}

/**
 * Whether two spans are the same stretch of time rather than neighbours: they
 * overlap by more than the slack, or one is an instant well inside the other.
 * @returns {boolean}
 */
function sharesTime(aFrom, aTo, bFrom, bTo) {
    if (Math.min(aTo, bTo) - Math.max(aFrom, bFrom) > SAME_RUN_SLACK_MS) return true;
    const inside = (t, from, to) => t > from + SAME_RUN_SLACK_MS && t < to - SAME_RUN_SLACK_MS;
    return (aTo === aFrom && inside(aFrom, bFrom, bTo)) || (bTo === bFrom && inside(bFrom, aFrom, aTo));
}

/**
 * What combat dropped on each day, from all three recordings, each drop once.
 *
 * ## Which recording answers for a stretch of time
 *
 * None of them for a whole day. Every recording is gathered under the run it
 * recorded — the battle feed's readings and the archived snapshot by the run's
 * `combatStartTime`, a loot log entry by the run whose start it shares — and
 * each run is costed by {@link combatRunDayValues}: the most any recording of it
 * had seen by each instant. For any stretch of time the answer is whichever saw
 * furthest into it, and the others add only what it missed — in practice the
 * live feed for every hour the tab was open, the loot log or archive for the
 * tail after it closed, and the offline row for time spent offline.
 *
 * A loot log entry sharing no run's start is a run nobody else recorded, and
 * counts whole over its own span. One that lies across a DIFFERENT run's time
 * is set aside and counted: one action cannot be two runs, and adding it would
 * count the other run's drops a second time.
 *
 * @param {Object} input
 * @param {Array<Object>} [input.liveDays] - Combat loot recorder rows
 * @param {Array<Object>} [input.sessions] - Archived combat runs, and the live one
 * @param {Array<{start: number, end: number, value: number}>} [input.entries] - Combat loot log entries
 * @param {Array<Array<number>>} [input.offline] - Offline windows
 * @param {Function} input.price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {{byDay: Map<string, {value: number, live: number, log: number, archive: number}>,
 *   cededByDay: Map<string, number>, coveredDays: Set<string>, watchedDays: Set<string>,
 *   liveSince: number|null, ambiguousEntries: number}} Per-day value and what raised it,
 *   the offline share handed on, the days some recording covered, the days the live feed
 *   watched, where the live record starts, and the entries set aside
 */
export function combatLootByDay({ liveDays = [], sessions = [], entries = [], offline = [], price = () => null } = {}) {
    const runs = new Map();
    const runAt = (start) => {
        let run = runs.get(start);
        if (!run) {
            run = { start, readings: [], end: start, items: 0, watched: false, logged: false };
            runs.set(start, run);
        }
        return run;
    };

    let liveSince = null;
    for (const row of liveDays || []) {
        for (const [key, held] of Object.entries(row?.runs || {})) {
            // A labyrinth run's key is not a date; not every engine's `Date.parse` is sure to say so
            if (key.startsWith(LABYRINTH_RUN_PREFIX)) continue;
            const start = Date.parse(key);
            if (!Number.isFinite(start)) continue;
            const run = runAt(start);
            const readings = (held?.stretches || []).flatMap((stretch) => [stretch?.first, stretch?.last]);
            for (const reading of readings) {
                if (!Number.isFinite(reading?.t)) continue;
                const { value, items } = lootCountsValue(reading.loot, price);
                run.readings.push({ t: reading.t, value, kind: 'live' });
                run.items = Math.max(run.items, items);
                run.end = Math.max(run.end, reading.t);
                run.watched = true;
                if (liveSince === null || reading.t < liveSince) liveSince = reading.t;
            }
        }
    }

    for (const session of sessions || []) {
        const start = Date.parse(session?.combatStartTime);
        if (!Number.isFinite(start)) continue;
        const loot = combatSessionLootValue(session, price);
        const end = start + Math.max(0, num(session?.durationSeconds)) * 1000;
        const run = runAt(start);
        run.readings.push({ t: end, value: loot.value, kind: 'archive' });
        run.items = Math.max(run.items, loot.items);
        run.end = Math.max(run.end, end);
    }

    // Each run's own feed-and-archive span, before any entry joins it: what an
    // entry is checked against for belonging to a different run
    const spans = [...runs.values()].map((run) => ({ run, from: run.start, to: run.end }));

    const logRuns = [];
    let ambiguousEntries = 0;
    for (const entry of entries || []) {
        if (!Number.isFinite(entry?.start)) continue;
        const end = Number.isFinite(entry.end) && entry.end > entry.start ? entry.end : entry.start;
        let home = null;
        for (const run of runs.values()) {
            const gap = Math.abs(run.start - entry.start);
            if (gap <= SAME_RUN_SLACK_MS && (!home || gap < Math.abs(home.start - entry.start))) home = run;
        }
        if (spans.some(({ run, from, to }) => run !== home && sharesTime(entry.start, end, from, to))) {
            ambiguousEntries += 1;
            continue;
        }
        const reading = { t: end, value: num(entry.value), kind: 'log' };
        if (home) {
            home.readings.push(reading);
            home.end = Math.max(home.end, end);
            home.logged = true;
        } else {
            logRuns.push({ start: entry.start, readings: [reading], end, items: 0, watched: false, logged: true });
        }
    }

    const byDay = new Map();
    const cededByDay = new Map();
    const coveredDays = new Set();
    const watchedDays = new Set();
    for (const run of [...runs.values(), ...logRuns]) {
        const result = combatRunDayValues(run.start, run.readings, offline);
        for (const [day, part] of result.days) {
            const held = byDay.get(day) || { value: 0, live: 0, log: 0, archive: 0 };
            for (const key of Object.keys(held)) held[key] += part[key];
            byDay.set(day, held);
        }
        for (const [day, value] of result.ceded) cededByDay.set(day, (cededByDay.get(day) || 0) + value);

        // A run that recorded loot, or that the live feed or the loot log was
        // watching, covers the days it ran. One whose only record is an empty
        // loot map does not, and stays a counted gap
        const spanDays = daySharesOfSpan(run.start, run.end).map(({ day }) => day);
        if (run.watched) for (const day of spanDays) watchedDays.add(day);
        if (run.watched || run.logged || run.items > 0) for (const day of spanDays) coveredDays.add(day);
    }

    return { byDay, cededByDay, coveredDays, watchedDays, liveSince, ambiguousEntries };
}

/** What a labyrinth run is entered with, and takes from the bag at its start */
const LABYRINTH_SUPPLIES = ['torch', 'shroud', 'beacon'];

/**
 * Two ledger copies of one run as one: the supplies of the copy that saw more spent, the larger count of each reward,
 * and the end of a copy that saw it. Nothing is added up, since both watched the same run.
 * @param {Object} a - One copy
 * @param {Object} b - The other
 * @returns {Object} A ledger record
 */
function oneLedgerRun(a, b) {
    const spent = (run) => LABYRINTH_SUPPLIES.reduce((sum, kind) => sum + num(run?.spent?.[kind]), 0);
    const [fuller, other] = spent(b) > spent(a) ? [b, a] : [a, b];
    const merged = { ...fuller };

    const hasLoot = (run) => Boolean(run.loot) && typeof run.loot === 'object';
    if (hasLoot(a) || hasLoot(b)) {
        merged.loot = { ...(hasLoot(fuller) ? fuller.loot : {}) };
        for (const [itemHrid, count] of Object.entries(hasLoot(other) ? other.loot : {})) {
            merged.loot[itemHrid] = Math.max(num(merged.loot[itemHrid]), num(count));
        }
    }
    if (!merged.crates && other.crates) merged.crates = other.crates;
    merged.itemHrids = { ...other.itemHrids };
    for (const [kind, itemHrid] of Object.entries(fuller.itemHrids || {})) {
        if (itemHrid || !merged.itemHrids[kind]) merged.itemHrids[kind] = itemHrid;
    }

    // An end that was seen beats one that was inferred; of two seen the earlier, of two inferred the later sighting
    const sawEnd = [a, b].filter((run) => run.endedByInference !== true);
    merged.endedByInference = sawEnd.length === 0;
    merged.endedAt =
        sawEnd.length > 0
            ? Math.min(...sawEnd.map((run) => num(run.endedAt)))
            : Math.max(num(a.endedAt), num(b.endedAt));
    // The supplies are whole only where one copy saw the run from its door to its end
    merged.startTrusted = sawEnd.some((run) => run.startTrusted === true);
    return merged;
}

/**
 * The labyrinth runs the ledger holds, one per run: a run filed under two spellings of its start is one run.
 * @param {Array<Object>} ledger - The labyrinth run ledger's ring
 * @returns {Map<number, Object>} Start in epoch ms → the run
 */
function ledgerRunsByStart(ledger) {
    const byStart = new Map();
    for (const run of Array.isArray(ledger) ? ledger : []) {
        const start = num(run?.startedMs) || Number(labyrinthRunStamp(run?.key));
        if (!Number.isFinite(start) || start <= 0) continue;
        const held = byStart.get(start);
        byStart.set(start, held ? oneLedgerRun(held, run) : run);
    }
    return byStart;
}

/**
 * What a ledger run took from the bag at its start and what of it came back.
 * @param {Object} run - A labyrinth run ledger record
 * @returns {{locked: Object<string, number>, returned: Object<string, number>, whole: boolean}|null} Drop maps, and
 *   whether that is all of it (false when the run was joined part-way, its end was not seen, or its crates are not
 *   recorded); null when the run says nothing of its supplies
 */
function labyrinthSupplies(run) {
    const locked = {};
    const returned = {};
    let known = false;
    let whole = run?.startTrusted === true && run?.endedByInference !== true;
    for (const kind of LABYRINTH_SUPPLIES) {
        const itemHrid = run?.itemHrids?.[kind];
        const spent = num(run?.spent?.[kind]);
        const left = num(run?.left?.[kind]);
        if (!itemHrid) {
            // An empty slot has nothing to spend; an amount with no item named is a cost nothing can price
            if (spent > 0) whole = false;
            continue;
        }
        known = true;
        if (spent + left > 0) locked[itemHrid] = (locked[itemHrid] || 0) + spent + left;
        if (left > 0) returned[itemHrid] = (returned[itemHrid] || 0) + left;
    }
    if (run?.crates && typeof run.crates === 'object') {
        for (const itemHrid of Object.values(run.crates)) {
            if (typeof itemHrid !== 'string' || !itemHrid) continue;
            known = true;
            locked[itemHrid] = (locked[itemHrid] || 0) + 1;
        }
    } else whole = false;
    return known ? { locked, returned, whole } : null;
}

/**
 * What the labyrinth brought on each day, less the supplies its runs used, each reward once.
 *
 * ## The rewards
 *
 * Three records read the same running total of a run: the live readings (`combat-loot-recorder.js`), the run ledger's
 * last sighting of it, and a loot log entry. They are gathered under the run and costed by {@link combatRunDayValues},
 * the way combat's are, so a run is worth the most any one of them saw.
 *
 * A loot log entry does not share its run's start: it opens at the run's first explore action, which has been seen from
 * seconds to most of a day after the run was entered. Exploring stopped and queued again in the same run keeps that
 * opening time and the total so far, so entries that open together are one run and later ones are other runs. So its
 * run is the latest known one that had started by then and was still being seen: to its end, or, where nobody saw the
 * end, to its last sighting. One that opens after that is another run. An entry that lies across the start of another
 * known run is set aside, and an entry with no known run is a run of its own. Entries of unknown runs that overlap are
 * one run: nobody is in two at once.
 *
 * ## The supplies
 *
 * Only the ledger has them. They leave the bag when the run starts and what was not used comes back when it ends, so
 * they are booked at those two moments. One that falls in offline time is already in the Welcome Back summary and is
 * left to the offline row, and so is the return of a run that was last seen before an offline stretch and not again
 * until it had ended, whether the end was then inferred or read at the login.
 *
 * A run with no reward reading at all (the ledger has kept rewards since 2026-12-28 only) is left out, supplies too:
 * booked, it would show as a loss.
 *
 * @param {Object} input
 * @param {Array<Object>} [input.liveDays] - Combat loot recorder rows
 * @param {Array<Object>} [input.ledger] - The labyrinth run ledger
 * @param {Array<Object>} [input.entries] - Loot log entries, of any action
 * @param {Array<Array<number>>} [input.offline] - Offline windows
 * @param {Function} input.value - `(drops, from, to) => number`, what a set of items is worth; the span is the time
 *   they came in, for naming what could not be priced
 * @returns {{byDay: Map<string, number>, since: number|null, runs: Array<{from: number, to: number,
 *   rewards: 'whole'|'part'|'none', supplies: 'whole'|'part'|'none'}>, ambiguousEntries: number}} Per-day net, where
 *   the records start, the runs with what is known of their rewards (`part`: at least what is counted, the last of it may
 *   have gone unseen; `none`: left out) and supplies, and the entries set aside
 */
export function labyrinthByDay({ liveDays = [], ledger = [], entries = [], offline = [], value = () => 0 } = {}) {
    const byDay = new Map();
    const add = (day, amount) => {
        if (Number.isFinite(amount) && amount !== 0) byDay.set(day, (byDay.get(day) || 0) + amount);
    };

    const runs = new Map();
    const runAt = (start) => {
        if (!runs.has(start))
            runs.set(start, { start, readings: [], lastSeen: null, ended: null, inferred: null, record: null });
        return runs.get(start);
    };
    for (const row of liveDays || []) {
        for (const [key, held] of Object.entries(row?.runs || {})) {
            if (!key.startsWith(LABYRINTH_RUN_PREFIX)) continue;
            const start = Number(key.slice(LABYRINTH_RUN_PREFIX.length));
            if (!Number.isFinite(start)) continue;
            const run = runAt(start);
            for (const reading of (held?.stretches || []).flatMap((stretch) => [stretch?.first, stretch?.last])) {
                if (!Number.isFinite(reading?.t)) continue;
                run.readings.push({ t: reading.t, value: value(reading.loot, start, reading.t), kind: 'live' });
                run.lastSeen = Math.max(run.lastSeen ?? reading.t, reading.t);
            }
        }
    }
    for (const [start, record] of ledgerRunsByStart(ledger)) {
        const run = runAt(start);
        run.record = record;
        const endedAt = Math.max(num(record.endedAt), start);
        if (record.endedByInference !== true) run.ended = endedAt;
        else run.inferred = endedAt;
        // Runs from before the ledger kept the rewards have no `loot`, which is no reading and not a run of nothing
        if (record.loot && typeof record.loot === 'object') {
            run.readings.push({ t: endedAt, value: value(record.loot, start, endedAt), kind: 'archive' });
        }
    }

    const known = [...runs.values()].sort((a, b) => a.start - b.start);
    const maxKnown = (a, b) => (a === null || b === null ? (a ?? b) : Math.max(a, b));
    for (const [index, run] of known.entries()) {
        // An end nobody saw is filed at the ledger's last sighting of the run, or, after a lost connection, at its first
        // of the next one, which says nothing about when this one was last seen
        const wasSeen = run.inferred !== null && run.inferred < (known[index + 1]?.start ?? Infinity);
        if (wasSeen || run.lastSeen === null) run.lastSeen = maxKnown(run.lastSeen, run.inferred);
        run.until = run.ended ?? maxKnown(run.lastSeen, run.inferred) ?? run.start;
    }
    const holds = (run, t) => (run.ended === null ? t <= run.until : t < run.until);
    const loose = [];
    let ambiguousEntries = 0;
    const explored = (entries || [])
        .filter((entry) => String(entry?.actionHrid || '').startsWith('/actions/labyrinth/'))
        .map((entry) => ({ entry, from: Date.parse(entry.startTime), ended: Date.parse(entry.endTime) }))
        .filter(({ from }) => Number.isFinite(from))
        .sort((a, b) => a.from - b.from);
    for (const { entry, from, ended } of explored) {
        const to = Number.isFinite(ended) && ended > from ? ended : from;
        if (known.some(({ start }) => start > from + SAME_RUN_SLACK_MS && start < to - SAME_RUN_SLACK_MS)) {
            ambiguousEntries += 1;
            continue;
        }
        const reading = { t: to, value: value(entry.drops, from, to), kind: 'log' };
        // The run it opened in; only an entry that opened in none may be one stamped just before its run's start
        const before = known.findLast(({ start }) => start <= from);
        const home =
            before && holds(before, from)
                ? before
                : known.find(({ start }) => start > from && start <= from + SAME_RUN_SLACK_MS);
        if (!home) {
            loose.push({ start: from, end: to, reading });
            continue;
        }
        home.readings.push(reading);
        // It saw the run for longer than anything else did
        if (home.ended === null) home.until = Math.max(home.until, to);
    }

    const all = [...known];
    for (const { start, end, reading } of loose.sort((a, b) => a.start - b.start)) {
        const last = all.at(-1);
        if (last?.loose && (start < last.end || start === last.start)) {
            last.readings.push(reading);
            last.end = Math.max(last.end, end);
        } else all.push({ start, end, readings: [reading], record: null, loose: true });
    }

    let since = null;
    const seen = [];
    for (const run of all) {
        for (const [day, part] of combatRunDayValues(run.start, run.readings, offline).days) add(day, part.value);
        if (since === null || run.start < since) since = run.start;

        const supplies = run.record ? labyrinthSupplies(run.record) : null;
        const lastReading = Math.max(...run.readings.map(({ t }) => t));
        const sawAll = Number.isFinite(run.ended) && lastReading >= run.ended - SAME_RUN_SLACK_MS;
        seen.push({
            from: run.start,
            to: Math.max(run.start, num(run.record?.endedAt), lastReading),
            rewards: run.readings.length === 0 ? 'none' : sawAll ? 'whole' : 'part',
            supplies: supplies ? (supplies.whole ? 'whole' : 'part') : 'none',
        });
        if (!supplies || run.readings.length === 0) continue;

        const wasOffline = (t) => offline.some(([start, end]) => t >= start && t <= end);
        if (!wasOffline(run.start)) {
            add(localDayId(run.start), -value(supplies.locked, run.start, run.start));
        }
        const endedAt = Math.max(num(run.record.endedAt), run.start);
        const next = known.find(({ start }) => start > run.start)?.start ?? Infinity;
        // Last seen before an offline stretch and not again until it had ended. Compared with the slack, because the
        // sightings are this device's stamps and the stretch the server's
        const until = run.ended === null ? next : Math.min(next, endedAt);
        const endedUnseenOffline =
            run.lastSeen !== null &&
            offline.some(
                ([start, end]) => end > run.lastSeen && start > run.lastSeen - SAME_RUN_SLACK_MS && start < until
            );
        if (!wasOffline(endedAt) && !endedUnseenOffline) {
            add(localDayId(endedAt), value(supplies.returned, endedAt, endedAt));
        }
    }
    return { byDay, since, runs: seen, ambiguousEntries };
}

/**
 * What gathering gained on each day, from the loot log and the live record,
 * each drop once.
 *
 * The two record different things. A loot log entry is the action's running
 * total since it started (`L` over `[start, end]`); the live record is what each
 * stretch the tab watched gained, from the inventory deltas. So they are not
 * points on one curve the way combat's are, and are combined span by span:
 *
 * - every live stretch counts whole on its own day — it is a measurement;
 * - an entry adds only what it saw beyond the live stretches inside its span,
 *   spread over the part of its span nobody watched, with offline time left to
 *   the offline row as everywhere else.
 *
 * Over an entry's span that is the most either recording saw, never both added.
 * A live gain up to `SAME_RUN_SLACK_MS` past the entry's end is taken as inside
 * it, because the two are stamped by different clocks: a misjudged edge can
 * only shrink what the entry adds, so a clock skew costs an undercount, never a
 * double count.
 *
 * Live and log are matched by action hrid and time, not by id: one character
 * runs one action at a time, so a gain of the same action inside the entry's
 * span is the same drop.
 *
 * @param {Object} input
 * @param {Array<Object>} [input.liveDays] - Item flow recorder rows
 * @param {Array<{actionHrid: string, start: number, end: number, value: number}>} [input.entries] -
 *   Gathering loot log entries, valued
 * @param {Array<Array<number>>} [input.offline] - Offline windows
 * @param {Function} input.price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {{byDay: Map<string, number>, liveSince: number|null}} Per-day value, and where the
 *   live record starts
 */
export function gatheringByDay({ liveDays = [], entries = [], offline = [], price = () => null } = {}) {
    const byDay = new Map();
    const add = (day, value) => {
        if (Number.isFinite(value) && value !== 0) byDay.set(day, (byDay.get(day) || 0) + value);
    };

    const live = [];
    let liveSince = null;
    for (const row of liveDays || []) {
        for (const held of Object.values(row?.gathering || {})) {
            for (const stretch of held?.stretches || []) {
                if (!Number.isFinite(stretch?.from)) continue;
                const to = Number.isFinite(stretch.to) && stretch.to > stretch.from ? stretch.to : stretch.from;
                const { value } = lootCountsValue(stretch.gained, price);
                live.push({ tag: held.a, from: stretch.from, to, value });
                add(row.d, value);
                if (liveSince === null || stretch.from < liveSince) liveSince = stretch.from;
            }
        }
    }

    addSpanExcess({
        live,
        entries: (entries || []).map((entry) => ({ ...entry, tag: entry?.actionHrid })),
        offline,
        add,
    });

    return { byDay, liveSince };
}

/**
 * Add what a span recording saw BEYOND the live stretches inside its span, and
 * nothing else — the rule that keeps two recordings of one stretch of time from
 * being added together.
 *
 * The two shapes it reconciles are the ones every pair here comes in: a live
 * record of what each watched stretch gained, which is a measurement and counts
 * whole on its own day, and a recording of a running total over a whole span (a
 * loot log entry, an archived combat run), which can only add the part of its
 * total the live stretches did not already account for. Over the span that is
 * the most either recording saw, never their sum — the same rule
 * {@link combatRunDayValues} applies to combat's three readings of one total.
 *
 * `tag` is what makes two recordings recordings of the SAME thing: the action
 * hrid for gathering, one constant for combat consumables (one character fights
 * one run at a time, so any combat consumption inside a run's span is that
 * run's). A live stretch is credited to the span by the share of its time inside
 * it; one with no length is its instant. Slack of `SAME_RUN_SLACK_MS` past the
 * end takes a stretch as inside, because the two are stamped by different
 * clocks and a misjudged edge must cost an undercount, never a double count.
 *
 * @param {Object} input
 * @param {Array<{tag: string, from: number, to: number, value: number}>} [input.live] - Live stretches
 * @param {Array<{tag: string, start: number, end: number, value: number}>} [input.entries] - Span recordings
 * @param {Array<Array<number>>} [input.offline] - Offline windows, left to the offline row
 * @param {Function} input.add - `(day, value) => void`, called only with the excess
 */
export function addSpanExcess({ live = [], entries = [], offline = [], add }) {
    for (const entry of entries || []) {
        if (!Number.isFinite(entry?.start)) continue;
        const start = entry.start;
        const end = Number.isFinite(entry.end) && entry.end > start ? entry.end : start;
        const reach = end + SAME_RUN_SLACK_MS;

        // What the live record saw of this tag inside the entry's span
        const mine = (live || []).filter((stretch) => stretch.tag === entry.tag);
        let watched = 0;
        for (const stretch of mine) {
            if (stretch.to === stretch.from) {
                if (stretch.from >= start && stretch.from <= reach) watched += stretch.value;
                continue;
            }
            const overlap = Math.min(stretch.to, reach) - Math.max(stretch.from, start);
            if (overlap > 0) watched += stretch.value * (overlap / (stretch.to - stretch.from));
        }

        const extra = num(entry.value) - watched;
        if (!(extra > 1e-9 * Math.max(1, watched))) continue;

        // The rest belongs to the time nobody watched, and to the whole span
        // when the watched stretches cover all of it. A short drop of the
        // connection does not end a stretch, so the offline windows inside one
        // are taken out of it: nobody watched those either
        const pieces = onlinePieces(
            start,
            end,
            mine.flatMap((stretch) => onlinePieces(stretch.from, stretch.to, offline))
        );
        // A sliver beside a stretch is the wait for its next completion rather
        // than time that made anything, so it takes a share only when there is
        // nothing else for the rest to belong to
        const missed = pieces.flatMap(([a, b]) => {
            const online = onlinePieces(a, b, offline);
            return [...onlinePieces(a, b, online), ...online.filter(([from, to]) => to - from > SAME_RUN_SLACK_MS)];
        });
        const unwatched = missed.length > 0 ? missed : pieces;
        const length = unwatched.reduce((sum, [a, b]) => sum + (b - a), 0);
        if (!(length > 0)) {
            spreadOnline(extra, start, end, offline, add);
            continue;
        }
        for (const [a, b] of unwatched) spreadOnline(extra * ((b - a) / length), a, b, offline, add);
    }
}

/** One character fights one run at a time, so every combat consumable recording is of the same thing */
const COMBAT_CONSUMABLE_TAG = 'combat';

/**
 * What combat food and drink cost on each day, from both recordings, each swig
 * and each bite counted once.
 *
 * - the **live record** (`item-flow-recorder.js`): every combat food or drink
 *   whose count fell by one while the game was open, kept as what each unbroken
 *   watched stretch used up;
 * - the **archived runs**, the fifty most recent, each carrying its own
 *   estimate of what every player consumed over the run.
 *
 * They are combined by {@link addSpanExcess}: a live stretch counts whole on its
 * day, and a run adds only what its own figure saw beyond the live stretches
 * inside its span, spread across the part of that span nobody watched. Over a
 * run that is the most either recording saw, never both added — so a run that
 * is BOTH archived and watched live is counted once, at the larger figure.
 *
 * Time spent offline is left to the offline row, which counts the food eaten
 * then from the Welcome Back summary's own signed item delta. The live record
 * cannot see offline consumption at all: its inventory mirror is re-seeded at
 * login, so the fall that happened while away is never a delta.
 *
 * @param {Object} input
 * @param {Array<Object>} [input.liveDays] - Item flow recorder rows
 * @param {Array<Object>} [input.sessions] - Archived combat runs, and the live one
 * @param {Array<Array<number>>} [input.offline] - Offline windows
 * @param {Function} input.price - `(itemHrid, enhancementLevel) => number|null`
 * @returns {{byDay: Map<string, number>, liveSince: number|null}} What was burned each
 *   day as a POSITIVE cost, and where the live record starts
 */
export function combatConsumablesByDay({ liveDays = [], sessions = [], offline = [], price = () => null } = {}) {
    const byDay = new Map();
    const add = (day, value) => {
        if (Number.isFinite(value) && value !== 0) byDay.set(day, (byDay.get(day) || 0) + value);
    };

    const live = [];
    let liveSince = null;
    for (const row of liveDays || []) {
        for (const stretch of row?.combatConsumables?.stretches || []) {
            if (!Number.isFinite(stretch?.from)) continue;
            const to = Number.isFinite(stretch.to) && stretch.to > stretch.from ? stretch.to : stretch.from;
            const { value } = lootCountsValue(stretch.used, price);
            live.push({ tag: COMBAT_CONSUMABLE_TAG, from: stretch.from, to, value });
            add(row.d, value);
            if (liveSince === null || stretch.from < liveSince) liveSince = stretch.from;
        }
    }

    const entries = [];
    for (const session of sessions || []) {
        const start = Date.parse(session?.combatStartTime);
        if (!Number.isFinite(start)) continue;
        let value = 0;
        for (const consumable of ownCombatPlayer(session)?.consumables || []) {
            const consumed = num(consumable?.consumed);
            if (consumed <= 0 || !consumable?.itemHrid) continue;
            value += consumed * dropUnitValue(price, consumable.itemHrid, 0);
        }
        if (value <= 0) continue;
        // The live stretches are device stamps, so the span is read off the device's own: when the run was last
        // seen, and how long it had run by then. The server start stands in for a record with no such stamp
        const length = Math.max(0, num(session?.durationSeconds)) * 1000;
        const end = num(session?.timestamp) || start + length;
        entries.push({ tag: COMBAT_CONSUMABLE_TAG, start: end - length, end, value });
    }

    addSpanExcess({ live, entries, offline, add });
    return { byDay, liveSince };
}

/**
 * Split a window's net worth delta across the activity that is recorded for it.
 *
 * @param {Object} input - Everything the attribution reads
 * @param {number} input.from - Window start, milliseconds
 * @param {number} input.to - Window end, milliseconds
 * @param {Array<Object>} [input.series] - Net worth snapshots `{t, total}`
 * @param {Array<Object>} [input.lootEntries] - Loot log entries
 * @param {Function} [input.actionType] - `(actionHrid) => string|null`
 * @param {Array<Object>} [input.productionDays] - Recorder rows
 *   `{d, outputValue, inputValue, offlineProfit, unpricedActions}`
 * @param {Array<Object>} [input.alchemySessions] - Stored alchemy sessions
 * @param {Array<Object>} [input.enhancementSessions] - Stored enhancement sessions
 * @param {Array<Object>} [input.tradeFills] - Trade ledger fill records
 * @param {Array<Object>} [input.combatSessions] - Archived combat runs
 * @param {Array<Object>} [input.combatLootDays] - Combat loot recorder rows `{d, runs, offline}`, labyrinth runs among
 *   them
 * @param {Array<Object>} [input.labyrinthRuns] - The labyrinth run ledger
 * @param {Array<Object>} [input.itemFlowDays] - Item flow recorder rows
 *   `{d, gathering, keys, drinks, combatConsumables}`
 * @param {Array<Object>} [input.taskCompletions] - Claimed task records `{completedAt, coins, tokens, items}`
 * @param {Array<Object>} [input.taskRerolls] - Retired-task reroll records `{retiredAt, goldSpent, cowbellsSpent}`
 * @param {Array<Object>} [input.chestDays] - Chest opening recorder rows `{d, openings}`
 * @param {Array<Object>} [input.detailSnapshots] - Item-level snapshots `{t, items}`
 * @param {number} [input.sessionCap] - How many runs the history keeps
 * @param {number} [input.archivedSessionCount] - How many of `combatSessions` are archived (all, by default)
 * @param {Function} input.price - `(itemHrid, enhancementLevel) => number|null`
 * @param {Function} [input.basisPrice] - Cost-basis fallback for what was consumed
 * @param {Function} [input.holdingPrice] - What net worth carries an item at, for
 *   gains (drops, rewards, chest contents) the market cannot price
 * @param {Function} [input.carriedAt] - `(itemHrid) => {value, partial}|null`, what net worth carries an opened
 *   chest and its key at, and whether that is a minimum
 * @param {Function} [input.leftOut] - `(itemHrid) => boolean`, whether a net worth setting leaves the item out, so
 *   that gaining or using one moves nothing
 * @param {Function} [input.bulkOf] - `(itemHrid) => number|null`, an alchemy item's bulk multiplier
 * @param {Function} [input.alchemyFeeOf] - `(itemHrid, kind, bulk) => number`, one alchemy attempt's coin fee
 * @param {Function} [input.alchemyOutputsOf] - `(itemHrid, kind) => Array<string>|null`, what one alchemy input's own
 *   output table can give, which the sessions record; null when the table is not known
 * @param {number} [input.marketTax] - Sell tax rate
 * @param {Object|null} [input.repriced] - What `repricedInWindow` gave for this window and `series`
 * @returns {{
 *   from: number, to: number,
 *   days: Array<{day: string, sources: Object, explained: number, delta: number|null, residual: number|null,
 *     parts: Object|null, categories: Object|null}>,
 *   totals: {sources: Object, explained: number, delta: number|null, residual: number|null, categories: Object|null,
 *     coveredDays: {first: string, last: string}|null, chests: {loot: number, worth: number},
 *     alchemyKinds: Object<string, number>,
 *     parts: Object|null, movers: Array<Object>, ownWhy: Array<string>, unrecordedDays: Array<string>,
 *     recordedSince: number|null, pricesPending: boolean,
 *     repricingChanges: Array<{day: string, text: string}>},
 *   marketMovement: Object|null,
 *   coverage: Object<string, number|null>,
 *   unpricedAlchemySessions: number,
 *   unpricedEnhancementSessions: number,
 *   partlyPricedEnhancementSessions: number,
 *   unpricedProductionActions: number,
 *   partialOfflineSessions: number,
 *   partlyPricedChests: number,
 *   unpricedSourceItems: Object<string, Array<string>>,
 *   minimumSourceItems: Object<string, Array<string>>,
 *   labyrinthBasis: {runs: number, noRewards: number, partRewards: number, noSupplies: number,
 *     partSupplies: number, ambiguousEntries: number},
 *   combatBasis: {lootLogDays: number, sessionDays: number, liveDays: number, archiveDays: number,
 *     uncoveredDays: number, sessions: number, emptySessions: number, sessionsHeld: number,
 *     sessionCap: number, capReached: boolean, liveSince: number|null, lastLootLog: number|null,
 *     offlineCombat: number, ambiguousEntries: number, combatRan: boolean}
 * }} The attribution
 */
export function attributeGoldSources(input) {
    const {
        from,
        to,
        series = [],
        lootEntries = [],
        actionType = () => null,
        productionDays = [],
        alchemySessions = [],
        enhancementSessions = [],
        tradeFills = [],
        combatSessions = [],
        combatLootDays = [],
        labyrinthRuns = [],
        itemFlowDays = [],
        taskCompletions = [],
        taskRerolls = [],
        chestDays = [],
        detailSnapshots = [],
        sessionCap = DEFAULT_SESSION_CAP,
        // How many of `combatSessions` are archived runs: the run in progress is appended to that list but
        // is not in the archive, so counting it would read 49 archived plus the live one as a full archive
        archivedSessionCount = combatSessions.length,
        price = () => null,
        // Cost-basis lookups fall further than income ones: an alchemy input
        // with no market price can still have a material cost or an expected
        // value, and "what did this consume" is exactly the question those answer. Defaults to the plain pricer.
        basisPrice = price,
        // What net worth carries an item at, for gains the market cannot price
        // — see `createHoldingPricer`. Defaults to the plain pricer.
        holdingPrice = price,
        // Which chest key a chest takes to open: `(chestHrid) => keyHrid|null`
        chestKeyOf = () => null,
        // What net worth carries an opened chest and its key at: `(itemHrid) => {value, partial}|null`.
        // Defaults to the gain pricer, every price of it whole
        carriedAt = null,
        leftOut = () => false,
        // An alchemy item's bulk multiplier, for sessions that did not record one: `(itemHrid) => number|null`
        bulkOf = () => null,
        // The coins one alchemy attempt costs: `(itemHrid, kind, bulk) => number`
        alchemyFeeOf = () => 0,
        alchemyOutputsOf = () => null,
        marketTax = MARKET_TAX,
        repriced = null,
    } = input || {};

    /**
     * A gain's unit worth: the market, and failing that the valuation net
     * worth itself carries the item at. A drop or reward nothing quotes still
     * raised net worth by that much, and valuing it at nothing sent exactly
     * that much to the residual.
     * @param {string} itemHrid
     * @param {number} [enhancementLevel]
     * @returns {number|null}
     */
    const dropPrice = (itemHrid, enhancementLevel = 0) => {
        const market = price(itemHrid, enhancementLevel);
        return Number.isFinite(market) ? market : holdingPrice(itemHrid, enhancementLevel);
    };

    const days = daysBetween(from, to);
    const inWindow = new Set(days);
    const tallies = new Map(days.map((day) => [day, emptyTally()]));

    /**
     * @param {string} day - Day id
     * @param {string} key - Source key
     * @param {number} value - Coins to add
     */
    const add = (day, key, value) => {
        if (!inWindow.has(day) || !Number.isFinite(value) || value === 0) return;
        tallies.get(day)[key] += value;
    };

    // Items a priced row counted at nothing because nothing could price them, per row. A set of distinct items
    // (a drop key's level folded in), not a count of calls: one unpriced drop seen in forty runs is one item. Read
    // at draw time from the recordings that touch the window, so nothing is stored and a day recorded before
    // this existed reads as it always did.
    //
    // The recordings are read whole rather than through the reconcile that picks between them, so an item that
    // only the discarded one of two recordings of a stretch carried is named too: the mild side (a "≥" a little
    // over-cautious), never a short figure drawn as complete.
    const unpricedSourceItems = Object.fromEntries(Object.keys(PRICED_SOURCE_KINDS).map((key) => [key, new Set()]));
    const noteUnpriced = (source, itemHrid, enhancementLevel, count) => {
        if (!itemHrid || itemHrid === COIN_HRID || !(num(count) > 0)) return;
        const level = num(enhancementLevel);
        if (Number.isFinite(dropPrice(itemHrid, level))) return;
        unpricedSourceItems[source].add(level > 0 ? `${itemHrid}+${level}` : itemHrid);
    };
    const noteDrops = (source, drops) => {
        for (const [key, count] of Object.entries(drops || {})) {
            const { itemHrid, enhancementLevel } = splitDropKey(key);
            noteUnpriced(source, itemHrid, enhancementLevel, count);
        }
    };
    // Boxes an income row booked at what net worth carries them at, where that is itself only a minimum
    const minimumSourceItems = Object.fromEntries(Object.keys(PRICED_SOURCE_KINDS).map((key) => [key, new Set()]));
    const spanInWindow = (from, to) => daySharesOfSpan(from, to).some(({ day }) => inWindow.has(day));

    // When the character was offline, from the Welcome Back summaries the
    // combat recorder kept. The offline row counts those periods' gains whole,
    // so the combat recordings leave them to it
    const offlineWindows = [];
    for (const row of combatLootDays || []) {
        for (const window of row?.offline || []) {
            if (Array.isArray(window) && window[1] > window[0]) offlineWindows.push([window[0], window[1]]);
        }
    }

    // Loot log: combat and gathering. Production actions are deliberately not
    // read from here — the log records what an action produced but not what it
    // consumed, and the production recorder below has both halves.
    //
    // Both are held aside, because the same action is usually recorded live as
    // well, and the recordings are reconciled rather than added. An entry's end
    // is when its drops were current, which is what makes it a reading of the
    // run at that instant
    const combatEntries = [];
    const gatheringEntries = [];
    let lastCombatLootLog = null;
    for (const entry of lootEntries || []) {
        const t = Date.parse(entry?.startTime);
        if (!Number.isFinite(t)) continue;
        const type = actionType(entry.actionHrid);
        if (type === '/action_types/combat') {
            if (lastCombatLootLog === null || t > lastCombatLootLog) lastCombatLootLog = t;
            const end = Date.parse(entry.endTime);
            if (spanInWindow(t, Number.isFinite(end) && end > t ? end : t)) noteDrops('combat', entry.drops);
            combatEntries.push({
                start: t,
                end: Number.isFinite(end) && end > t ? end : t,
                value: lootEntryValue(entry, dropPrice),
            });
            continue;
        }
        if (!GATHERING_ACTION_TYPES.includes(type)) continue;
        // Held aside like combat, to be reconciled with the live record. Spread
        // over the span the action ran: a week-long foraging queue booked to
        // the day it began sat outside every window that asked about it
        const end = Date.parse(entry.endTime);
        if (spanInWindow(t, Number.isFinite(end) && end > t ? end : t)) noteDrops('gathering', entry.drops);
        gatheringEntries.push({
            actionHrid: entry.actionHrid,
            start: t,
            end: Number.isFinite(end) && end > t ? end : t,
            value: lootEntryValue(entry, dropPrice),
        });
    }

    // Offline stretches are the offline row's — the Welcome Back delta already
    // holds what was gathered there
    const gathering = gatheringByDay({
        liveDays: itemFlowDays,
        entries: gatheringEntries,
        offline: offlineWindows,
        price: dropPrice,
    });
    for (const [day, value] of gathering.byDay) add(day, 'gathering', value);

    // Production recorder: already per day, already valued
    let unpricedProductionActions = 0;
    let partialOfflineSessions = 0;
    for (const row of productionDays || []) {
        if (!row?.d) continue;
        add(row.d, 'production', num(row.outputValue) - num(row.inputValue));
        add(row.d, 'offline', num(row.offlineProfit));
        // Actions the recorder could not value at all, because one of their
        // items has no market price. They are in the residual, not the
        // production row, and the panel says so rather than letting the
        // production figure look complete
        if (inWindow.has(row.d)) {
            unpricedProductionActions += num(row.unpricedActions);
            // Welcome Back sessions whose figure left an unpriced item out (flagged by the recorder)
            partialOfflineSessions += Object.keys(
                row.offlinePartial && typeof row.offlinePartial === 'object' ? row.offlinePartial : {}
            ).length;
        }
    }

    // Task claims: the reward payload as the server itemised it, per local day
    for (const entry of taskCompletions || []) {
        const t = num(entry?.completedAt);
        if (!t) continue;
        add(localDayId(t), 'tasks', taskCompletionValue(entry, dropPrice));
        if (inWindow.has(localDayId(t))) {
            noteUnpriced('tasks', '/items/task_token', 0, entry.tokens);
            for (const item of entry.items || []) noteUnpriced('tasks', item?.itemHrid, 0, item?.count);
        }
    }

    // Task rerolls: what the board cost to reshuffle, the other half of what it
    // paid. Cowbells at net worth's own valuation, which is null exactly when
    // net worth leaves cowbells out — and then spending one moved nothing
    const cowbellValue = num(holdingPrice('/items/cowbell', 0));
    for (const entry of taskRerolls || []) {
        const t = num(entry?.retiredAt);
        if (!t) continue;
        add(localDayId(t), 'taskRerolls', -(num(entry.goldSpent) + num(entry.cowbellsSpent) * cowbellValue));
    }

    // Chest openings: already per day, and netted against what the chests were
    // themselves worth
    let unpricedChestItems = 0;
    let unpricedChests = 0;
    let unpricedChestKeys = 0;
    let partlyPricedChests = 0;
    const chestSides = new Map();
    const chestCarriedAt = carriedAt || wholePrices(dropPrice);
    /**
     * What a set of gained items is worth at the value net worth holds each at: a box at exactly what the chest row
     * takes off when it is opened, so gaining and opening one never counts it twice.
     * @param {string} source - Source key, for what had no price or only a minimum
     * @param {Object<string, number>} drops - Drop key to count
     * @param {boolean} noted - Whether the gain touches the window, so its gaps are worth naming
     * @returns {number} Coins
     */
    const heldValue = (source, drops, noted) => {
        let value = 0;
        for (const [key, count] of Object.entries(drops || {})) {
            const { itemHrid, enhancementLevel } = splitDropKey(key);
            if (!itemHrid || !(num(count) > 0) || leftOut(itemHrid)) continue;
            const carried = itemHrid === COIN_HRID || enhancementLevel > 0 ? null : chestCarriedAt(itemHrid);
            if (carried) value += carried.value * num(count);
            else value += dropUnitValue(dropPrice, itemHrid, enhancementLevel) * num(count);
            if (!noted) continue;
            if (!carried) noteUnpriced(source, itemHrid, enhancementLevel, count);
            else if (carried.partial) minimumSourceItems[source].add(itemHrid);
        }
        return value;
    };
    const labyrinth = labyrinthByDay({
        liveDays: combatLootDays,
        ledger: labyrinthRuns,
        entries: lootEntries,
        offline: offlineWindows,
        value: (drops, start, end) => heldValue('labyrinth', drops, spanInWindow(start, end)),
    });
    for (const [day, value] of labyrinth.byDay) add(day, 'labyrinth', value);
    const labyrinthRunsSeen = labyrinth.runs.filter((run) => spanInWindow(run.from, run.to));

    for (const row of chestDays || []) {
        if (!row?.d) continue;
        const day = chestOpeningDayValue(row, dropPrice, chestCarriedAt, chestKeyOf);
        add(row.d, 'chests', day.value);
        if (!inWindow.has(row.d)) continue;
        const sides = chestSides.get(row.d) || { loot: 0, worth: 0 };
        chestSides.set(row.d, { loot: sides.loot + day.loot, worth: sides.worth + day.worth });
        unpricedChestItems += day.unpricedItems;
        unpricedChests += day.unpricedChests;
        unpricedChestKeys += day.unpricedKeys;
        partlyPricedChests += day.partlyPricedChests;
    }

    // Alchemy and enhancement runs are spread over the days they ran, for the
    // same reason the combat runs below are: an AFK grind is one session that
    // lasts as long as the queue does, and booking its whole net to the day it
    // began put a multi-day run entirely outside every window that was asking
    // about it. Which day each attempt really landed on is unknowable from a
    // session total, so the uniform-by-time share is the honest estimate, and
    // it is exact for the common one-day session. A session recorded before
    // the trackers kept an end has no span at all, and `daySharesOfSpan` gives
    // it its start day whole — which is what it always got.
    const offlineLogins = offlineLoginsOf(offlineWindows, productionDays);
    let unpricedAlchemySessions = 0;
    const alchemyKinds = new Map(days.map((day) => [day, emptyAlchemyKinds()]));
    // The one way into the Alchemy row, so its lines cannot come to anything else
    const addAlchemy = (day, kind, value) => {
        add(day, 'alchemy', value);
        const kinds = alchemyKinds.get(day);
        if (kinds && Number.isFinite(value)) kinds[Object.hasOwn(kinds, kind) ? kind : 'other'] += value;
    };
    for (const session of alchemySessions || []) {
        const t = num(session?.startTime);
        if (!t) continue;
        const end = sessionSpanEnd(session, t);
        const net = alchemySessionNet(session, price, basisPrice, bulkOf, alchemyFeeOf, holdingPrice);
        if (net === null) {
            if (spanInWindow(t, end)) unpricedAlchemySessions += 1;
            continue;
        }
        // A run resumed after a login took in what it made while offline, and the offline row counts that whole
        const gaps = bookedAlchemyGaps(session, offlineLogins);
        const offline = gaps.reduce(
            (sum, gap) =>
                sum +
                num(
                    alchemySessionNet(
                        alchemyGapSession(session, gap),
                        price,
                        basisPrice,
                        bulkOf,
                        alchemyFeeOf,
                        holdingPrice
                    )
                ),
            0
        );
        spreadAroundGaps(net - offline, t, end, gaps, offlineWindows, (day, value) =>
            addAlchemy(day, session.kind, value)
        );
    }

    // The side drops the trackers leave out. Each run at its own span: an alchemy action drops them at a steady rate
    for (const run of alchemySideDrops(lootEntries, alchemySessions, alchemyOutputsOf)) {
        const value = heldValue('alchemy', run.drops, spanInWindow(run.start, run.end));
        spreadOnline(value, run.start, run.end, offlineWindows, (day, part) => addAlchemy(day, run.kind, part));
    }

    let unpricedEnhancementSessions = 0;
    let partlyPricedEnhancementSessions = 0;
    for (const session of enhancementSessions || []) {
        const t = num(session?.startTime);
        if (!t) continue;
        // A resumed or merged run is valued leg by leg, each on its own days
        const legs = enhancementLegNets(session, t, price, basisPrice, offlineLogins);
        if (legs) {
            // Every leg that can be valued is booked; one that cannot is left out on its own, and
            // the session counts as unpriced (none valued) or partly priced (some valued)
            for (const { day, amount } of legs.entries) add(day, 'enhancement', amount);
            if (legs.unpricedLegs > 0 && legs.unpricedDays.some((day) => inWindow.has(day))) {
                if (legs.pricedLegs > 0) partlyPricedEnhancementSessions += 1;
                else unpricedEnhancementSessions += 1;
            }
            continue;
        }
        const shares = enhancementDayShares(session, t);
        const gaps = bookedOfflineGaps(session, offlineLogins);
        // Read at the level the last gap left the item at, which the recorded level may not show yet
        const read = gaps.length > 0 ? { ...session, currentLevel: standingLevel(session) } : session;
        const net = enhancementSessionNet(read, price, basisPrice);
        if (net === null) {
            if (shares.some(({ day }) => inWindow.has(day))) unpricedEnhancementSessions += 1;
            continue;
        }
        const missed = missedOfflineMoves(session, stretchesOf(session, t), offlineLogins, gaps);
        const offline = offlineGapNet([...gaps, ...missed], levelPricer(session, price, basisPrice));
        for (const { day, share } of shares) add(day, 'enhancement', (net - offline) * share);
    }

    // Every fill at today's valuation of what changed hands, the rule the other
    // rows follow — see `marketplaceByDay`
    const market = marketplaceByDay(tradeFills, marketTax, dropPrice);
    let unpricedMarketFills = 0;
    for (const [day, figures] of Object.entries(market)) {
        add(day, 'marketplace', figures.value);
        add(day, 'marketTax', -figures.tax);
        if (inWindow.has(day)) unpricedMarketFills += figures.unpriced;
    }

    // What combat burned, from the live record and the archived runs together —
    // see `combatConsumablesByDay` for which one answers for which run. An
    // archived run's own figure is SPREAD across the days it ran by time,
    // because booking a twelve-day AFK grind to its start day put it outside
    // every window. Food eaten while offline is in the Welcome Back summary's
    // item delta, and so already in the offline row; that stretch is left to it.
    const consumables = combatConsumablesByDay({
        liveDays: itemFlowDays,
        sessions: combatSessions,
        offline: offlineWindows,
        price: dropPrice,
    });
    for (const [day, cost] of consumables.byDay) add(day, 'consumables', -cost);

    let sessionsInWindow = 0;
    let emptyLootSessions = 0;
    let earliestSession = null;
    for (const session of combatSessions || []) {
        const t = Date.parse(session?.combatStartTime);
        if (!Number.isFinite(t)) continue;
        if (earliestSession === null || t < earliestSession) earliestSession = t;

        const spanEnd = t + Math.max(0, num(session?.durationSeconds)) * 1000;
        if (!daySharesOfSpan(t, spanEnd).some(({ day }) => inWindow.has(day))) continue;
        sessionsInWindow += 1;
        if (combatSessionLootValue(session, price).items === 0) emptyLootSessions += 1;
        const own = ownCombatPlayer(session);
        for (const drop of Object.values(own?.loot || {})) {
            noteUnpriced('combat', drop?.itemHrid, drop?.enhancementLevel, drop?.count);
        }
        for (const used of own?.consumables || []) noteUnpriced('consumables', used?.itemHrid, 0, used?.consumed);
    }

    // Dungeon entry keys spent and drinks used up skilling, at the value net
    // worth carried each at
    for (const row of itemFlowDays || []) {
        if (!row?.d) continue;
        for (const [itemHrid, count] of Object.entries(row.keys || {})) {
            add(row.d, 'dungeonKeys', -num(count) * num(dropPrice(itemHrid, 0)));
            if (inWindow.has(row.d)) noteUnpriced('dungeonKeys', itemHrid, 0, count);
        }
        for (const [itemHrid, count] of Object.entries(row.drinks || {})) {
            add(row.d, 'skillingDrinks', -num(count) * num(dropPrice(itemHrid, 0)));
            if (inWindow.has(row.d)) noteUnpriced('skillingDrinks', itemHrid, 0, count);
        }
        // The live gathering and combat-consumable stretches, which the reconcile above priced
        if (!inWindow.has(row.d)) continue;
        for (const held of Object.values(row.gathering || {})) {
            for (const stretch of held?.stretches || []) noteDrops('gathering', stretch?.gained);
        }
        for (const stretch of row.combatConsumables?.stretches || []) noteDrops('consumables', stretch?.used);
    }
    // The live combat feed: the running loot total read at the start and end of each watched stretch
    for (const row of combatLootDays || []) {
        if (!row?.d || !inWindow.has(row.d)) continue;
        for (const [key, held] of Object.entries(row.runs || {})) {
            if (key.startsWith(LABYRINTH_RUN_PREFIX)) continue;
            for (const stretch of held?.stretches || []) {
                noteDrops('combat', stretch?.first?.loot);
                noteDrops('combat', stretch?.last?.loot);
            }
        }
    }

    // The drops, from all three recordings reconciled run by run — see
    // `combatLootByDay` for which one answers for which stretch of time
    const combatLoot = combatLootByDay({
        liveDays: combatLootDays,
        sessions: combatSessions,
        entries: combatEntries,
        offline: offlineWindows,
        price: dropPrice,
    });

    // What fed each day, so the panel can say so rather than calling a fallback
    // and a gap alike "Measured"
    let lootLogCombatDays = 0;
    let sessionCombatDays = 0;
    let liveCombatDays = 0;
    let archiveCombatDays = 0;
    let uncoveredCombatDays = 0;
    let offlineCombat = 0;
    const combatRan = sessionsInWindow > 0 || days.some((day) => combatLoot.watchedDays.has(day));
    for (const day of days) {
        const part = combatLoot.byDay.get(day);
        if (part && part.value !== 0) {
            add(day, 'combat', part.value);
            if (part.log > 0) lootLogCombatDays += 1;
            if (part.live > 0 || part.archive > 0) sessionCombatDays += 1;
            if (part.live > 0) liveCombatDays += 1;
            if (part.archive > 0) archiveCombatDays += 1;
        }
        offlineCombat += combatLoot.cededByDay.get(day) || 0;
        // Only a gap when something proves combat happened this window at all;
        // a character who does not fight has no gap, it has no combat
        if (combatRan && !combatLoot.coveredDays.has(day)) uncoveredCombatDays += 1;
    }

    // The net worth each day closed at, and what the day before closed at, so a
    // day's delta is a measurement rather than a difference of interpolations
    const closeSnapshots = dailyCloseSnapshots(series);
    const closes = {};
    for (const [id, snapshot] of Object.entries(closeSnapshots)) closes[id] = snapshot.total;

    /**
     * The last day's close before a day, as the whole snapshot.
     * @param {string} day - Day id
     * @returns {Object|null} The snapshot, or null
     */
    const snapshotBefore = (day) => {
        let best = null;
        const start = dayStart(day);
        for (const [id, snapshot] of Object.entries(closeSnapshots)) {
            const t = dayStart(id);
            if (t >= start) continue;
            if (best === null || t > best.t) best = { t, snapshot };
        }
        return best?.snapshot ?? null;
    };

    // The window's delta is measured end to end, not summed from the days: a
    // day with no snapshot has no delta of its own, and summing would silently
    // drop whatever happened across it.
    //
    // The baseline is the last close before the window, and failing that the
    // first close inside it — a window that reaches back further than the
    // history does still has a measurable change, just a shorter one than it
    // was asked for.
    const firstDay = days[0];
    const closedDays = days.filter((day) => Number.isFinite(closes[day]));
    let openingSnapshot = firstDay ? snapshotBefore(firstDay) : null;
    let firstClosed = 0;
    if (openingSnapshot === null && closedDays.length > 0) {
        openingSnapshot = closeSnapshots[closedDays[0]];
        firstClosed = 1;
    }
    const closingSnapshot = closedDays.length > firstClosed ? closeSnapshots[closedDays[closedDays.length - 1]] : null;
    const openingClose = openingSnapshot?.total ?? null;
    const lastClose = closingSnapshot?.total ?? null;
    const windowDelta = Number.isFinite(lastClose) && Number.isFinite(openingClose) ? lastClose - openingClose : null;
    const windowSettingChange =
        windowDelta === null
            ? 0
            : stepBetween(series, openingSnapshot?.t ?? -Infinity, closingSnapshot?.t ?? -Infinity);

    // The days the window's measured change actually covers. It runs from the opening close to the last
    // close, so with the history starting inside the window the opening day is already in the opening
    // figure (the change measured from its close on), and days after the last close are not in the
    // closing one. Adding those days' sources to the explained total, while the change leaves them out,
    // pushed their income out of the residual and into a window that never measured it.
    const firstCovered = windowDelta === null || firstClosed === 0 ? 0 : days.indexOf(closedDays[0]) + 1;
    const lastCovered = windowDelta === null ? days.length - 1 : days.indexOf(closedDays[closedDays.length - 1]);

    // What prices did, from the record made beside the history: see networth-repriced.js
    // A few minutes of a longer window would read as prices standing still: left out of its days and totals alike
    const usable = repriced?.totals?.tooShort ? null : repriced;
    const repricedDays = usable?.days || [];
    const corrections = tradeCorrections(
        tradeFills,
        repriced?.prices,
        dropPrice,
        days.length > 0 ? dayStart(days[0]) : from
    );
    const correctionOver = (over) => {
        const entries = over.map((day) => corrections.get(day)).filter(Boolean);
        const total = (key) => entries.reduce((sum, entry) => sum + entry[key], 0);
        return {
            overlap: total('coins'),
            unsure: Math.round(total('unsure')),
            unsureMoves: Math.round(total('unsureMoves')),
            unseen: total('unseen') > total('traded') / 2,
        };
    };

    const rows = [];
    const totalsSources = emptyTally();
    const totalsChests = { loot: 0, worth: 0 };
    const totalsAlchemyKinds = emptyAlchemyKinds();
    let totalExplained = 0;

    for (const [index, day] of days.entries()) {
        const sources = tallies.get(day);
        let explained = 0;
        for (const key of SOURCE_KEYS) explained += sources[key];
        if (index >= firstCovered && index <= lastCovered) {
            for (const key of SOURCE_KEYS) totalsSources[key] += sources[key];
            for (const kind of Object.keys(totalsAlchemyKinds)) totalsAlchemyKinds[kind] += alchemyKinds.get(day)[kind];
            totalsChests.loot += chestSides.get(day)?.loot || 0;
            totalsChests.worth += chestSides.get(day)?.worth || 0;
            totalExplained += explained;
        }

        const closeSnapshot = closeSnapshots[day] || null;
        const previousSnapshot = snapshotBefore(day);
        const close = closes[day];
        const previous = previousSnapshot?.total ?? null;
        const delta = Number.isFinite(close) && Number.isFinite(previous) ? close - previous : null;

        // A setting change (turning on a token switch) moves net worth without anyone earning anything: the day
        // delta stays the real one, and the step is named in its own line instead of sitting in the residual
        const settingChange =
            delta === null ? 0 : stepBetween(series, previousSnapshot?.t ?? -Infinity, closeSnapshot?.t ?? -Infinity);

        const parts =
            delta === null
                ? null
                : changeParts({
                      net: delta,
                      earned: explained,
                      settingChange,
                      repriced: repricedDays.find((entry) => entry.day === day),
                      ...correctionOver([day]),
                  });

        rows.push({
            day,
            sources,
            explained,
            delta,
            settingChange,
            residual: parts?.notExplained ?? null,
            parts,
            // What the day's change was made of, by asset category — null on a
            // day with only one close, because there is no pair to difference
            categories: delta === null ? null : categoryBreakdown(previousSnapshot, closeSnapshot),
        });
    }

    const totalsParts =
        windowDelta === null
            ? null
            : changeParts({
                  net: windowDelta,
                  earned: totalExplained,
                  settingChange: windowSettingChange,
                  repriced: usable?.totals,
                  ...correctionOver(days.slice(firstCovered, lastCovered + 1)),
              });
    const pricesRecorded = Number.isFinite(totalsParts?.moved);

    return {
        from,
        to,
        days: rows,
        totals: {
            sources: totalsSources,
            // The first and last day the totals span, null when that is every day of the window or nothing was
            // measured
            coveredDays:
                windowDelta !== null && days.length > 0 && (firstCovered > 0 || lastCovered < days.length - 1)
                    ? { first: days[firstCovered], last: days[lastCovered] }
                    : null,
            explained: totalExplained,
            delta: windowDelta,
            settingChange: windowSettingChange,
            // The two sides of the chest row, over the same days
            chests: totalsChests,
            // The Alchemy row by action, over the same days
            alchemyKinds: totalsAlchemyKinds,
            repricingChanges:
                windowDelta === null
                    ? []
                    : repricingChanges(series, openingSnapshot?.t ?? -Infinity, closingSnapshot?.t ?? -Infinity),
            residual: totalsParts?.notExplained ?? null,
            // The measured change as parts that add up to it, the items whose price moved it most, and the days whose
            // price moves were not recorded. `recordedSince` is when the record begins, where that is inside the change;
            // `pricesPending` says that there is none to show yet
            parts: totalsParts,
            movers: pricesRecorded ? repriced.totals.movers : [],
            ownWhy: pricesRecorded ? repriced.totals.ownWhy : [],
            unrecordedDays: pricesRecorded ? repriced.totals.missingDays : [],
            recordedSince: (pricesRecorded && repriced.totals.recordedSince) || null,
            pricesPending: !pricesRecorded && repriced?.totals?.pending === true,
            categories: windowDelta === null ? null : categoryBreakdown(openingSnapshot, closingSnapshot),
        },
        // Price drift on stock held through the detail snapshots' own window,
        // which is about a day and is NOT one of the local days above. Reported
        // on its own for exactly that reason
        marketMovement: marketMovement(detailSnapshots),
        coverage: {
            // Split the same way the attribution loop above splits them: the
            // loot log holds both, and answering "combat has been recorded
            // since" with the date of a foraging entry claims coverage for a
            // source that has never been seen.
            //
            // Combat now has two recordings, so its coverage is the earlier of
            // them: a character who never opened the loot log is covered from
            // its oldest archived run, and saying "nothing recorded" there
            // would be as wrong as the zero this replaced
            combat: earlierOf(
                earlierOf(
                    earliest(lootEntries, (entry) =>
                        actionType(entry?.actionHrid) === '/action_types/combat' ? Date.parse(entry?.startTime) : NaN
                    ),
                    earliestSession
                ),
                combatLoot.liveSince
            ),
            labyrinth: labyrinth.since,
            gathering: earlierOf(
                earliest(lootEntries, (entry) =>
                    GATHERING_ACTION_TYPES.includes(actionType(entry?.actionHrid)) ? Date.parse(entry?.startTime) : NaN
                ),
                gathering.liveSince
            ),
            production: earliest(productionDays, (row) => dayStart(row?.d)),
            tasks: earliest(taskCompletions, (entry) => num(entry?.completedAt) || NaN),
            taskRerolls: earliest(taskRerolls, (entry) => num(entry?.retiredAt) || NaN),
            chests: earliest(chestDays, (row) => dayStart(row?.d)),
            offline: earliest(productionDays, (row) => (row?.offlineProfit ? dayStart(row?.d) : NaN)),
            alchemy: earliest(alchemySessions, (session) => num(session?.startTime) || NaN),
            enhancement: earliest(enhancementSessions, (session) => num(session?.startTime) || NaN),
            marketplace: earliest(tradeFills, (fill) => num(fill?.t) || NaN),
            marketTax: earliest(tradeFills, (fill) => num(fill?.t) || NaN),
            // Two recordings here as well, so the earlier of them: a character
            // whose archive has rolled over is still covered by the live record
            consumables: earlierOf(
                earliest(combatSessions, (session) => Date.parse(session?.combatStartTime)),
                consumables.liveSince
            ),
            dungeonKeys: earliest(itemFlowDays, (row) => dayStart(row?.d)),
            skillingDrinks: earliest(itemFlowDays, (row) => dayStart(row?.d)),
        },
        unpricedAlchemySessions,
        unpricedEnhancementSessions,
        partlyPricedEnhancementSessions,
        unpricedProductionActions,
        partialOfflineSessions,
        unpricedChestItems,
        unpricedChests,
        unpricedChestKeys,
        // Openings whose chest or key net worth itself only carries at a minimum
        partlyPricedChests,
        unpricedMarketFills,
        // Per priced row (see PRICED_SOURCE_KINDS), the distinct items in the window that had no price and were
        // counted at nothing: `{combat: ['/items/x', '/items/y+3'], ...}`, a key absent or [] when none
        unpricedSourceItems: Object.fromEntries(
            Object.entries(unpricedSourceItems).map(([key, items]) => [key, [...items].sort()])
        ),
        // The boxes counted at a figure net worth itself holds only as a minimum, keyed the same way
        minimumSourceItems: Object.fromEntries(
            Object.entries(minimumSourceItems).map(([key, items]) => [key, [...items].sort()])
        ),
        // The runs behind the labyrinth row, and how many of them say what they used
        labyrinthBasis: {
            runs: labyrinthRunsSeen.length,
            // Left out whole, so the counts under it are of the other runs
            noRewards: labyrinthRunsSeen.filter(({ rewards }) => rewards === 'none').length,
            partRewards: labyrinthRunsSeen.filter(({ rewards }) => rewards === 'part').length,
            noSupplies: labyrinthRunsSeen.filter(({ rewards, supplies }) => rewards !== 'none' && supplies === 'none')
                .length,
            partSupplies: labyrinthRunsSeen.filter(({ rewards, supplies }) => rewards !== 'none' && supplies === 'part')
                .length,
            ambiguousEntries: labyrinth.ambiguousEntries,
        },
        // What actually fed the combat row, so the panel can say so rather than
        // calling a fallback and a gap alike "Measured"
        combatBasis: {
            lootLogDays: lootLogCombatDays,
            // The battle feed, live or archived — the panel's one word for both
            sessionDays: sessionCombatDays,
            liveDays: liveCombatDays,
            archiveDays: archiveCombatDays,
            uncoveredDays: uncoveredCombatDays,
            sessions: sessionsInWindow,
            emptySessions: emptyLootSessions,
            sessionsHeld: archivedSessionCount,
            sessionCap,
            // The archive's run bound only limits a window the live record
            // does not reach back to the start of
            capReached:
                archivedSessionCount >= sessionCap &&
                !(Number.isFinite(combatLoot.liveSince) && combatLoot.liveSince <= from),
            liveSince: combatLoot.liveSince,
            lastLootLog: lastCombatLootLog,
            // Combat loot inside offline windows, handed to the offline row
            offlineCombat,
            ambiguousEntries: combatLoot.ambiguousEntries,
            combatRan,
        },
    };
}
