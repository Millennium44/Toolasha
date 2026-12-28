/**
 * The roadmap's model: what an account earns hour by hour, and what it ends with when it buys these things in this
 * order. Pure: what an action pays and what a piece sells for come from the `adapters`, and nothing is written.
 *
 * A **world** is one set of prices over one stretch of days. A **run** is one account walked through it. The clock is
 * shared by the skills according to the schedule, coins are one pool, and each skill does the best-paying action it
 * can price at its level, in both the plan and what the plan is compared with.
 *
 * What a run is worth, as a change since the start (`netWorth`): coins, plus what the bought gear would sell for after
 * tax, plus house rooms at what they cost. `sellable` leaves the rooms out. Gear is counted at what a buyer pays now,
 * not at the ask, as the Net Worth panel can be set to: at the ask, buying the dearest piece on the market would cost
 * nothing, and any gain at all would make it worth buying. What nobody bids on counts at nothing, and is named.
 *
 * Once the coins are gone, a skill at a loss stops for want of them. What it would have gone on to lose is still taken
 * off (`unpaid`): otherwise spending the coins on anything would look like a gain, since it stops the loss sooner.
 *
 * Searches are generators that yield between pieces of work, so a page can run them a slice at a time: `finish(gen)`
 * runs one in a go.
 *
 * No purchase is left out of a search for looking poor. The only one passed over is one that cannot be paid for, or
 * used, before the plan ends.
 *
 * @typedef {import('../../utils/account-state.js').AccountState} AccountState
 * @typedef {import('../../utils/account-state.js').Purchase} Purchase
 *
 * @typedef {Object} RoadmapAdapters
 * @property {(state: AccountState, actionType: string, options: {sharedPrices: Object}) => Array<Object>} rates - What
 *   each action the state can start makes: `{actionHrid, requiredLevel, goldPerHour, xpPerHour, known, unpriced,
 *   unsold?, countsUpgradeCrafts, salesPerHour?}`; see `skillingRates`. `salesPerHour`: the part of the gold that comes
 *   from sales, after tax. No more may be counted as sold than the market takes
 * @property {(state: AccountState, actionType: string, options: {sharedPrices: Object}) => {labels: Object,
 *   numbers: Float64Array, width: number}} [rateTable] - `rates` with its figures as one list, see
 *   `skillingRateTable`. Asked in its place when there
 * @property {(piece: {itemHrid: string, enhancementLevel: number}) => number|null} salePrice - What a
 *   buyer pays for one now, before tax, whatever the player's pricing mode; null when nobody does
 * @property {number[]} levelXp - Total XP at each level, by level
 * @property {Array<{itemHrid: string, enhancementLevel: number, slot: string, requires: Array<{skillHrid: string,
 *   level: number}>, actionTypes: string[]}>} [ownedGear] - Pieces already owned that a planned skill could wear
 *
 * @typedef {Object} World
 * @property {number} end - Hours the plan covers
 */

import { applyPurchase, purchaseOutcome, stateKey, wearOwned } from '../../utils/account-state.js';
import { floorPriceAfterTax } from '../../utils/profit-constants.js';

const EPS = 1e-9;
const pieceKey = (piece) => `${piece.itemHrid}|${piece.enhancementLevel || 0}`;
export const skillOf = (actionType) => actionType.replace('/action_types/', '/skills/');

/** Run a search to its end without a pause */
export function finish(search) {
    let step = search.next();
    while (!step.done) step = search.next();
    return step.value;
}

/** The prices in force, as they are */
const atPrices = (fn) => fn();
/** `guessedSales`: a price cut was taken off a profit for want of sales */
const newRates = () => ({ byAccount: new WeakMap(), byKey: new Map(), guessedSales: false });
/** Levels between two readings of a rough world */
const ROUGH_STEP = 10;
/** Accounts kept at a time */
const HELD_ACCOUNTS = 10_000;
/** Figures of past readings kept at a time, 8 bytes each */
const HELD_NUMBERS = 40e6;

// --- The world -----------------------------------------------------------------------------------------------------

/**
 * One set of prices over the days of the plan.
 *
 * @param {AccountState} state - With its schedule set
 * @param {RoadmapAdapters} adapters
 * @param {Object} options
 * @param {number} options.hours - Hours the plan covers
 * @param {string[]} options.actionTypes - Which scheduled action types are planned
 * @param {Object} [options.pricing] - `run`: calls a function with these prices in force. `saleCut`: the share taken
 *   off every sale price
 * @param {number} [options.otherPerDay] - Coins a day from elsewhere
 * @param {Array<{at: number, actionTypes: string[]|null, gold: number, xp: number}>} [options.cuts] - From hour `at`
 *   on, those skills make this share of their gold and XP
 * @param {World|null} [options.sameAs] - A world whose rates are used again if it has the same `run`
 * @returns {World}
 */
export function createWorld(
    state,
    adapters,
    { hours, actionTypes, pricing = {}, otherPerDay = 0, cuts = [], sameAs = null, countRooms = true }
) {
    const run = pricing.run ?? atPrices;
    const day = (state.schedule?.hoursPerDay ?? 24) / 24;
    return {
        end: hours,
        adapters,
        run,
        saleCut: pricing.saleCut || 0,
        // Of every hour that passes, the part each skill gets
        skills: actionTypes.map((actionType) => ({
            actionType,
            skillHrid: skillOf(actionType),
            part: day * state.schedule.shares[actionType],
        })),
        otherPerHour: otherPerDay / 24,
        cuts: [...cuts].sort((a, b) => a.at - b.at),
        ownedGear: adapters.ownedGear || [],
        // What the adapter said, before the sale cut: the same for another world that asks at the same prices
        read:
            sameAs?.run === run
                ? sameAs.read
                : { readings: new Map(), labels: [], sharedPrices: {}, calls: 0, held: 0 },
        rates: newRates(),
        rough: false,
        countRooms,
        accounts: { ids: new WeakMap(), texts: new Map(), byKey: new Map(), purchases: new WeakMap() },
        sales: new Map(),
    };
}

/**
 * The same prices, with other coins coming in or buffs ending, or `rough`: rates read at every tenth level and taken
 * on a straight line between, which is how efficiency moves them. A search looks at thousands of accounts over dozens
 * of levels; what it finds is walked again on a world that is not rough. Rates already read are shared.
 */
export function variantOf(world, { otherPerDay, cuts, rough = false }) {
    return {
        ...world,
        rough,
        ...(rough === world.rough ? {} : { rates: newRates() }),
        ...(otherPerDay === undefined ? {} : { otherPerHour: otherPerDay / 24 }),
        ...(cuts ? { cuts: [...cuts].sort((a, b) => a.at - b.at) } : {}),
    };
}

/** An action's gold under this world's sale prices; `i`: its place in the reading */
function goldOf(world, { numbers, width }, i) {
    const gold = numbers[i * width];
    if (!world.saleCut) return gold;
    const sales = numbers[i * width + 2];
    // Without its sales, only the profit is there to cut
    const knowsSales = !Number.isNaN(sales);
    if (!knowsSales) world.rates.guessedSales = true;
    return gold - world.saleCut * (knowsSales ? sales : Math.abs(gold));
}

/** An action's XP an hour in a reading */
const xpIn = ({ numbers, width }, i) => numbers[i * width + 1];

/**
 * What one skill makes at one level with an account's gear, drinks and rooms.
 * @param {World} world
 * @param {AccountState} account - Its own level of the skill is not looked at
 * @param {Object} skill - One of `world.skills`
 * @param {number} level
 * @returns {{actionHrid: string|null, gold: number, xp: number, known: boolean, unpriced: Array<Object>,
 *   unsold: Array<Object>, countsUpgradeCrafts: boolean}} `known: false`: no action has a price and sells, and gold and
 *   XP are left out, not nothing.
 */
export function rateAt(world, account, skill, level) {
    const { byAccount, byKey } = world.rates;
    let tables = byAccount.get(account);
    if (!tables) byAccount.set(account, (tables = new Map()));
    let table = tables.get(skill);
    if (!table) {
        // Two ways to the same gear and rooms share one table
        const key = stateKey(account, [skill.actionType]);
        table = byKey.get(key);
        if (!table) {
            const { readings } = world.read;
            if (!readings.has(key)) readings.set(key, []);
            byKey.set(key, (table = { levels: [], readings: readings.get(key) }));
        }
        tables.set(skill, table);
    }
    if (!table.levels[level]) {
        if (world.rough) fillRough(world, account, skill, table, level);
        else table.levels[level] = readRate(world, rowsAt(world, account, skill, table, level));
    }
    return table.levels[level];
}

/** What the adapter says of one skill at one level, {@link packed}; asked once */
function rowsAt(world, account, skill, table, level) {
    const { sharedPrices, labels } = world.read;
    if (!table.readings[level]) {
        world.read.calls++;
        const held = account.skills[skill.skillHrid];
        const at = { ...account, skills: { ...account.skills, [skill.skillHrid]: { ...held, level } } };
        const { rates, rateTable } = world.adapters;
        const read = world.run(() => (rateTable ?? rates)(at, skill.actionType, { sharedPrices }));
        const reading = rateTable ? read : packed(labels, read);
        world.read.held += reading.numbers.length;
        if (world.read.held > HELD_NUMBERS) {
            // Asked again if needed again: three production skills would otherwise hold half a gigabyte
            for (const levels of world.read.readings.values()) levels.length = 0;
            world.read.held = reading.numbers.length;
        }
        table.readings[level] = reading;
    }
    return table.readings[level];
}

/** The figures of a row, in the order they are packed */
const FIGURES = ['goldPerHour', 'xpPerHour', 'salesPerHour'];

/**
 * Rows as one list of numbers beside what they are numbers of, which most readings share. A plan reads tens of
 * thousands of accounts, and a production skill has two hundred actions: as objects that is a gigabyte.
 * @param {Array<Object>} labels - Every set of labels so far, the last used first; added to
 * @param {Array<Object>} rows - From the adapter
 * @returns {{labels: {rows: Array<Object>, places: Map<string, number>}, numbers: Float64Array, width: number}} The
 *   figures of an action, in the order of {@link FIGURES}, start at its place times `width`. NaN is a figure not known
 */
function packed(labels, rows) {
    let at = labels.findIndex((set) => isLabelOf(set.rows, rows));
    if (at < 0) {
        labels.push({
            rows: rows.map(({ actionHrid, requiredLevel, known, unpriced, unsold, countsUpgradeCrafts }) => ({
                actionHrid,
                requiredLevel,
                known,
                unpriced,
                unsold,
                countsUpgradeCrafts,
            })),
            places: new Map(rows.map((row, i) => [row.actionHrid, i])),
        });
        at = labels.length - 1;
    }
    const found = labels[at];
    if (at > 0) labels.unshift(...labels.splice(at, 1));

    const numbers = new Float64Array(rows.length * FIGURES.length);
    let to = 0;
    for (const row of rows) {
        // Not a number is not 0: a missing figure stays missing
        for (const name of FIGURES) numbers[to++] = Number.isFinite(row[name]) ? row[name] : NaN;
    }
    return { labels: found, numbers, width: FIGURES.length };
}

const sameList = (a, b) => a?.length === b?.length && !a?.some((itemHrid, i) => itemHrid !== b[i]);

/** Whether these labels say of every row what it says of itself, its figures aside */
function isLabelOf(labels, rows) {
    if (labels.length !== rows.length) return false;
    for (let i = 0; i < rows.length; i++) {
        const [label, row] = [labels[i], rows[i]];
        if (
            label.actionHrid !== row.actionHrid ||
            label.requiredLevel !== row.requiredLevel ||
            label.known !== row.known ||
            label.countsUpgradeCrafts !== row.countsUpgradeCrafts ||
            !sameList(label.unpriced, row.unpriced) ||
            !sameList(label.unsold, row.unsold)
        ) {
            return false;
        }
    }
    return true;
}

const isPriced = ({ labels, numbers, width }, i) => labels.rows[i].known && !Number.isNaN(numbers[i * width]);

/**
 * The best action at each level between two readings, from the readings on both sides, or from the two above for an
 * action that starts between.
 */
function fillRough(world, account, skill, table, level) {
    const low = Math.floor(level / ROUGH_STEP) * ROUGH_STEP;
    const at = (steps) => {
        const from = Math.max(1, low + steps * ROUGH_STEP);
        return { from, read: rowsAt(world, account, skill, table, from) };
    };
    /** An action's place in a reading; -1 when it has no price there */
    const placeIn = ({ read }, actionHrid) => {
        const place = read.labels.places.get(actionHrid) ?? -1;
        return place >= 0 && isPriced(read, place) ? place : -1;
    };
    const [below, above] = [at(0), at(1)];
    let further = null;

    const starts = [];
    const lines = [];
    const names = [];
    above.read.labels.rows.forEach(({ actionHrid, requiredLevel }, i) => {
        if (!isPriced(above.read, i)) return;
        let [a, first, b, second] = [below, placeIn(below, actionHrid), above, i];
        const started = first >= 0;
        if (!started) {
            further ??= at(2);
            [a, first, b] = [above, i, further];
            second = placeIn(further, actionHrid);
        }
        const [from, to] = second >= 0 ? [b.read, second] : [a.read, first];
        const span = b.from - a.from;
        const gold = goldOf(world, a.read, first);
        const xp = xpIn(a.read, first);
        names.push(actionHrid);
        starts.push(started ? 0 : requiredLevel);
        lines.push(a.from, gold, (goldOf(world, from, to) - gold) / span, xp, (xpIn(from, to) - xp) / span);
    });
    for (let each = low; each < low + ROUGH_STEP; each++) {
        let best = -1;
        let bestGold = 0;
        for (let i = 0; i < names.length; i++) {
            if (starts[i] > each) continue;
            const gold = lines[i * 5 + 1] + lines[i * 5 + 2] * (each - lines[i * 5]);
            if (best >= 0 && gold <= bestGold) continue;
            [best, bestGold] = [i, gold];
        }
        const xp = best < 0 ? 0 : lines[best * 5 + 3] + lines[best * 5 + 4] * (each - lines[best * 5]);
        table.levels[each] = { actionHrid: names[best] ?? null, gold: bestGold, xp, known: best >= 0 };
    }
}

/** The best action of a reading, and what it says of the ones with no price */
function readRate(world, read) {
    const { rows } = read.labels;
    const rate = {
        actionHrid: null,
        gold: 0,
        xp: 0,
        known: false,
        unpriced: [],
        unsold: [],
        countsUpgradeCrafts: rows.some((row) => row.countsUpgradeCrafts),
    };
    rows.forEach((row, i) => {
        if (!isPriced(read, i)) {
            const [items, unsold] = [row.unpriced || [], row.unsold || []];
            // One that has a price and only does not sell is not for want of a price
            if (items.length || !unsold.length) rate.unpriced.push({ actionHrid: row.actionHrid, items });
            else rate.unsold.push({ actionHrid: row.actionHrid, items: unsold });
            return;
        }
        const gold = goldOf(world, read, i);
        if (rate.known && gold <= rate.gold) return;
        Object.assign(rate, { actionHrid: row.actionHrid, gold, xp: xpIn(read, i), known: true });
    });
    return rate;
}

/** What a piece brings after tax; null when nothing says */
function saleValue(world, piece) {
    const key = pieceKey(piece);
    if (!world.sales.has(key)) {
        const price = world.run(() => world.adapters.salePrice(piece));
        const known = Number.isFinite(price) && price >= 0;
        world.sales.set(key, known ? floorPriceAfterTax(price * (1 - world.saleCut)) : null);
    }
    return world.sales.get(key);
}

// --- A run ---------------------------------------------------------------------------------------------------------

/**
 * An account at the start, with the best of the gear it already owns put on. That is free, so the plan and what it is
 * compared with both start from here.
 * @param {World} world
 * @param {AccountState} state
 * @returns {Object} The run
 */
export function startRun(world, state) {
    const run = {
        t: 0,
        account: state,
        coins: state.coins,
        levels: new Map(
            world.skills.map(({ skillHrid }) => {
                const { level = 1, experience = 0 } = state.skills[skillHrid] || {};
                return [skillHrid, { level, xp: experience }];
            })
        ),
        // Sale value gained since the start, and what went into rooms
        gear: 0,
        rooms: 0,
        // What each bought piece was counted at
        counted: new Map(),
        bought: [],
        // What the skills at a loss would have lost since there was nothing left to lose
        unpaid: 0,
        shortAt: null,
        flow: null,
        // Owned gear whose level has not come yet
        locked: [],
        // What it was worth at every turn, when asked for
        points: null,
    };
    run.locked = world.ownedGear.filter((piece) => !meets(run, piece.requires));
    wearBest(
        world,
        run,
        world.ownedGear.filter((piece) => !run.locked.includes(piece))
    );
    return run;
}

/** `levels`, `counted` and `bought` are replaced and never changed, so a copy can share them */
const copyRun = (run) => ({ ...run, points: run.points && [...run.points] });

const levelOf = (run, skillHrid) => run.levels.get(skillHrid)?.level ?? run.account.skills[skillHrid]?.level ?? 1;

/** The level a requirement is held against. The total rises with every planned level gained */
function heldLevel(run, skillHrid) {
    if (skillHrid !== '/skills/total_level') return levelOf(run, skillHrid);
    let total = run.account.skills[skillHrid]?.level ?? 1;
    for (const [hrid, { level }] of run.levels) total += level - (run.account.skills[hrid]?.level ?? 1);
    return total;
}

export const meets = (run, requires) =>
    (requires || []).every(({ skillHrid, level }) => heldLevel(run, skillHrid) >= level);

/** The run's account with its coins and levels written in */
export function accountOf(run) {
    const skills = { ...run.account.skills };
    for (const [skillHrid, { level, xp }] of run.levels) {
        if (skills[skillHrid]) skills[skillHrid] = { ...skills[skillHrid], level, experience: xp };
    }
    const total = '/skills/total_level';
    if (skills[total]) skills[total] = { ...skills[total], level: heldLevel(run, total) };
    return { ...run.account, coins: run.coins, skills };
}

/** What the whole schedule pays an hour in this account at these levels */
function goldPerHour(world, run, account = run.account) {
    let gold = 0;
    for (const skill of world.skills) {
        gold += skill.part * rateAt(world, account, skill, levelOf(run, skill.skillHrid)).gold;
    }
    return gold;
}

/** Put on each of these owned pieces that makes a skill pay more, or pay the same with more XP */
function wearBest(world, run, pieces) {
    let better = pieces.length > 0;
    while (better) {
        better = false;
        for (const skill of world.skills) {
            const level = levelOf(run, skill.skillHrid);
            for (const piece of pieces) {
                if (!piece.actionTypes.includes(skill.actionType)) continue;
                const account = accountOf(run);
                let worn;
                try {
                    worn = wearOwned(account, piece, piece.slot, [skill.actionType]);
                } catch (error) {
                    // Sold or used up since, or a belt
                    if (error.problem) continue;
                    throw error;
                }
                if (worn === account) continue;
                const wearing = { ...run.account, kits: worn.kits };
                const before = rateAt(world, run.account, skill, level);
                const after = rateAt(world, wearing, skill, level);
                const same = Math.abs(after.gold - before.gold) <= EPS * Math.abs(before.gold);
                if (same ? after.xp <= before.xp * (1 + EPS) : after.gold <= before.gold) continue;
                run.account = wearing;
                run.flow = null;
                better = true;
            }
        }
    }
}

/** What comes in an hour now: coins, and XP by skill */
function flowOf(world, run) {
    if (run.flow) return run.flow;
    const rows = world.skills.map((skill) => {
        const rate = rateAt(world, run.account, skill, levelOf(run, skill.skillHrid));
        let { gold, xp } = rate;
        for (const cut of world.cuts) {
            if (cut.at > run.t + EPS) break;
            if (cut.actionTypes && !cut.actionTypes.includes(skill.actionType)) continue;
            if (gold > 0) gold *= cut.gold;
            xp *= cut.xp;
        }
        return { skillHrid: skill.skillHrid, gold: gold * skill.part, xp: rate.known ? xp * skill.part : 0 };
    });
    let coins = world.otherPerHour + rows.reduce((sum, row) => sum + row.gold, 0);
    let unpaid = 0;
    if (coins < 0 && run.coins <= EPS) {
        // Nothing left to lose: the skills at a loss run for as long as the rest pays for them
        run.shortAt ??= run.t;
        const loss = -rows.reduce((sum, row) => sum + Math.min(0, row.gold), 0);
        const share = loss > 0 ? Math.max(0, 1 + coins / loss) : 1;
        for (const row of rows) if (row.gold < 0) row.xp *= share;
        unpaid = -coins;
        coins = 0;
    }
    run.flow = { coins, unpaid, rows };
    return run.flow;
}

/** Hours until something changes what comes in; Infinity when nothing will */
function nextChange(world, run, flow) {
    let hours = Infinity;
    for (const { skillHrid, xp } of flow.rows) {
        const need = world.adapters.levelXp[levelOf(run, skillHrid) + 1];
        if (xp > 0 && need !== undefined) hours = Math.min(hours, (need - run.levels.get(skillHrid).xp) / xp);
    }
    const cut = world.cuts.find(({ at }) => at > run.t + EPS);
    if (cut) hours = Math.min(hours, cut.at - run.t);
    if (flow.coins < 0) hours = Math.min(hours, run.coins / -flow.coins);
    return Math.max(0, hours);
}

const pointOf = (run) => ({ t: run.t, coins: run.coins, gear: run.gear, rooms: run.rooms });

/** Let `hours` pass at a flow that does not change in them; `ends` when they end on the next change */
function pass(world, run, flow, hours, ends) {
    run.t += hours;
    run.coins += flow.coins * hours;
    run.unpaid += flow.unpaid * hours;
    if (flow.coins < 0 && run.coins < EPS * Math.max(1, -flow.coins)) run.coins = 0;
    let leveled = false;
    // The flow has every skill of the run in it
    const levels = new Map();
    for (const { skillHrid, xp } of flow.rows) {
        const held = run.levels.get(skillHrid);
        const total = held.xp + xp * hours;
        let { level } = held;
        const table = world.adapters.levelXp;
        while (xp > 0 && table[level + 1] !== undefined && total >= table[level + 1] * (1 - 1e-12) - EPS) level++;
        if (level !== held.level) leveled = true;
        levels.set(skillHrid, { level, xp: level === held.level ? total : Math.max(total, table[level]) });
    }
    run.levels = levels;
    run.points?.push(pointOf(run));
    if (!ends && !leveled) return;
    run.flow = null;
    if (!leveled || !run.locked.length) return;
    const unlocked = run.locked.filter((piece) => meets(run, piece.requires));
    run.locked = run.locked.filter((piece) => !unlocked.includes(piece));
    wearBest(world, run, unlocked);
}

/** Walk to the end of the plan, buying nothing more */
export function runOut(world, run) {
    while (run.t < world.end - EPS) {
        const flow = flowOf(world, run);
        const change = nextChange(world, run, flow);
        const left = world.end - run.t;
        pass(world, run, flow, Math.min(left, change), change <= left);
    }
    run.t = world.end;
    return run;
}

/**
 * The walk to the end with nothing bought, as the stretches in which nothing changes, worked out as they are asked for.
 * @yields {{run: Object, flow: Object, hours: number}} The last one is the end, 0 hours long
 */
function* legsOf(world, run) {
    const at = copyRun(run);
    while (at.t < world.end - EPS) {
        const flow = flowOf(world, at);
        const change = nextChange(world, at, flow);
        const hours = Math.min(world.end - at.t, change);
        yield { run: copyRun(at), flow, hours };
        pass(world, at, flow, hours, change <= hours + EPS);
    }
    at.t = world.end;
    yield { run: at, flow: flowOf(world, at), hours: 0 };
}

/**
 * All of {@link legsOf}. Every purchase looked at from the same point starts somewhere on it, so it is walked once.
 * @returns {Array<{run: Object, flow: Object, hours: number}>}
 */
export const trailOf = (world, run) => [...legsOf(world, run)];

/** {@link trailOf} a stretch at a time: on real rates one walk of three skills reads them a hundred times */
export function* walkTrail(world, run) {
    const trail = [];
    for (const leg of legsOf(world, run)) {
        trail.push(leg);
        yield;
    }
    return trail;
}

/**
 * What a run is worth as a change since the start. One of its `points` has no `unpaid`: that is what the account really
 * holds then, for the chart.
 */
export const valueOf = ({ coins, gear, rooms, unpaid = 0 }, start) => ({
    netWorth: coins - start.coins + gear + rooms - unpaid,
    sellable: coins - start.coins + gear - unpaid,
});

/** Everything of a kit as text; the order of its slots means nothing */
const kitText = ({ equipment, ...kit }) =>
    JSON.stringify([Object.entries(equipment).sort(([a], [b]) => (a < b ? -1 : 1)), kit]);

/**
 * The first account met with the same kits, items and rooms. The same purchases in another order end in the same
 * account, and what is worked out for one is then there for the other.
 * @param {World} world
 * @param {AccountState} account - Of this world: nothing but those three is looked at
 * @returns {AccountState}
 */
function sameAccount(world, account) {
    const { ids, texts, byKey } = world.accounts;
    const idOf = (part, textOf) => {
        let id = ids.get(part);
        if (id === undefined) {
            const text = textOf(part);
            id = texts.get(text) ?? texts.size;
            texts.set(text, id);
            ids.set(part, id);
        }
        return id;
    };
    const kits = Object.entries(account.kits).map(([type, kit]) => `${type}=${idOf(kit, kitText)}`);
    const items = Int32Array.from(account.items, (item) => idOf(item, JSON.stringify)).sort();
    const key = [idOf(account.houseRooms, JSON.stringify), ...kits, items.join()].join('|');
    if (byKey.has(key)) return byKey.get(key);
    if (byKey.size >= HELD_ACCOUNTS) {
        // Each holds what a hundred purchases would do to it. What is looked at again is worked out again
        byKey.clear();
        world.accounts.purchases = new WeakMap();
    }
    byKey.set(key, account);
    return account;
}

/**
 * What a purchase does to this account, given the coins and the levels for it: worked out once an account.
 * @returns {{outcome: Object, after: AccountState|null}} `outcome.problem` when time would not make it possible;
 *   `after` is for {@link accountWith}
 */
function purchaseIn(world, account, purchase) {
    const { purchases } = world.accounts;
    let known = purchases.get(account);
    if (!known) purchases.set(account, (known = new Map()));
    let row = known.get(purchase);
    if (!row) known.set(purchase, (row = { outcome: purchaseOutcome(...freely(account, purchase)), after: null }));
    return row;
}

/** An account with the coins for a purchase, and the purchase with nothing asked for it */
const freely = (account, purchase) => [
    { ...account, coins: Number.MAX_SAFE_INTEGER },
    purchase.requires?.length ? { ...purchase, requires: [] } : purchase,
];

/** The account once it has made a purchase that has no problem, its coins and levels as they were */
function accountWith(world, account, purchase) {
    const row = purchaseIn(world, account, purchase);
    if (!row.after) {
        const { coins, skills } = account;
        row.after = sameAccount(world, { ...applyPurchase(...freely(account, purchase)), coins, skills });
    }
    return row.after;
}

/**
 * The first moment on a trail at which a purchase can be paid for and used.
 * @param {World} world
 * @param {Iterable<Object>} trail - From {@link trailOf} or {@link legsOf}
 * @param {Purchase} purchase
 * @returns {Object|null} A run of its own standing there; null when that does not come
 */
export function whenBuyable(world, trail, purchase) {
    for (const { run, flow, hours } of trail) {
        if (!meets(run, purchase.requires)) continue;
        const { outcome } = purchaseIn(world, run.account, purchase);
        if (outcome.problem) return null;
        const short = outcome.netCost - run.coins;
        const wait = short <= 0 ? 0 : flow.coins > 0 ? short / flow.coins : Infinity;
        if (wait > hours) continue;
        const at = copyRun(run);
        if (wait > 0) {
            pass(world, at, flow, wait, false);
            at.coins = Math.max(at.coins, outcome.netCost);
        }
        // A piece bought at the last moment has no time to earn anything
        return at.t < world.end - EPS ? at : null;
    }
    return null;
}

/**
 * Buy it, now. Changes the run.
 * @param {World} world
 * @param {Object} run - Standing where the purchase can be paid for and used
 * @param {Purchase} purchase
 */
export function buy(world, run, purchase) {
    const { outcome } = purchaseIn(world, run.account, purchase);
    run.account = accountWith(world, run.account, purchase);
    run.coins -= outcome.netCost;
    run.counted = new Map(run.counted);

    // What left the account was worth something too: only the price paid beyond that is spent
    const priceIn = ({ itemHrid }) => purchase.cost.lines.findLast((line) => line.itemHrid === itemHrid)?.unitPrice;
    let given = 0;
    for (const piece of outcome.used) {
        const value = run.counted.get(pieceKey(piece)) ?? saleValue(world, piece) ?? priceIn(piece) ?? 0;
        given += value * piece.count;
        run.counted.delete(pieceKey(piece));
    }
    for (const piece of outcome.sold) {
        run.gear -= run.counted.get(pieceKey(piece)) ?? piece.coins;
        run.counted.delete(pieceKey(piece));
    }
    run.gear -= given;

    let resale = null;
    if (purchase.kind === 'room') {
        run.rooms += outcome.netCost + given;
    } else {
        const piece = { itemHrid: purchase.itemHrid, enhancementLevel: purchase.enhancementLevel || 0 };
        const owned = run.account.items.find((item) => pieceKey(item) === pieceKey(piece));
        const unsellable = owned?.sellable === false || String(run.account.gameMode || '').includes('ironcow');
        resale = unsellable ? null : saleValue(world, piece);
        run.counted.set(pieceKey(piece), resale ?? 0);
        run.gear += resale ?? 0;
    }
    const row = {
        id: purchase.id,
        at: run.t,
        netCost: outcome.netCost,
        resale,
        used: outcome.used,
        sold: outcome.sold,
        kept: outcome.kept,
    };
    run.bought = [...run.bought, row];
    run.flow = null;
    run.points?.push(pointOf(run));
}

/**
 * Buy these in this order, each as soon as it can be paid for and used. One that never can be is passed over.
 * @param {World} world
 * @param {Object} start - From {@link startRun}; not changed
 * @param {Purchase[]} order
 * @param {boolean} [traced] - Keep `points`: what it was worth at every turn, straight lines between them
 * @returns {Generator<undefined, Object>} The run at the end of the plan
 */
export function* walkOrder(world, start, order, traced = false) {
    let run = copyRun(start);
    if (traced) run.points = [pointOf(run)];
    for (const purchase of order) {
        const at = whenBuyable(world, legsOf(world, run), purchase);
        yield;
        if (!at) continue;
        buy(world, at, purchase);
        run = at;
    }
    return runOut(world, run);
}

/**
 * Which of these can be paid for and used at once when `lead` has been bought.
 * @param {World} world
 * @param {Object} start - From {@link startRun}; not changed
 * @param {Purchase[]} lead
 * @param {Purchase[]} purchases
 * @returns {Generator<undefined, Purchase[]>}
 */
export function* readyAfter(world, start, lead, purchases) {
    let run = copyRun(start);
    for (const purchase of lead) {
        const at = whenBuyable(world, legsOf(world, run), purchase);
        yield;
        if (!at) continue;
        buy(world, at, purchase);
        run = at;
    }
    const now = legsOf(world, run).next().value;
    return purchases.filter((purchase) => whenBuyable(world, [now], purchase)?.t <= run.t + EPS);
}

/** {@link walkOrder} in a go */
export const runOrder = (...args) => finish(walkOrder(...args));

// --- Which to buy --------------------------------------------------------------------------------------------------

const isBought = (run, purchase) => run.bought.some(({ id }) => id === purchase.id);

/**
 * Buy next what pays for itself soonest, and never what cannot before the end.
 * @param {World} world
 * @param {Object} start
 * @param {Purchase[]} purchases
 * @returns {Generator<undefined, Purchase[]>} The order
 */
export function* payback(world, start, purchases) {
    let run = copyRun(start);
    const order = [];
    while (run.t < world.end - EPS) {
        const now = goldPerHour(world, run);
        const income = flowOf(world, run).coins;
        let best = null;
        for (const purchase of purchases) {
            if (isBought(run, purchase) || !meets(run, purchase.requires)) continue;
            const { outcome } = purchaseIn(world, run.account, purchase);
            if (outcome.problem) continue;
            const { netCost } = outcome;
            const wait = netCost <= run.coins ? 0 : income > 0 ? (netCost - run.coins) / income : Infinity;
            if (run.t + wait >= world.end - EPS) continue;
            const gain = goldPerHour(world, run, accountWith(world, run.account, purchase)) - now;
            yield;
            if (!(gain > EPS * Math.abs(now))) continue;
            const hours = Math.max(0, netCost) / gain;
            if (run.t + wait + hours > world.end) continue;
            if (!best || hours < best.hours) best = { purchase, hours };
        }
        const trail = trailOf(world, run);
        const at = best && whenBuyable(world, trail, best.purchase);
        if (at) {
            buy(world, at, best.purchase);
            order.push(best.purchase);
            run = at;
            continue;
        }
        // Nothing yet: look again once a level or an ended buff has changed what things are worth
        if (trail.length < 2) break;
        run = trail[1].run;
    }
    return order;
}

/** What a run is worth, in coins and not as a change: enough to compare two of the same start */
const worthOf = ({ countRooms }, { coins, gear, rooms, unpaid }) => coins + gear + (countRooms ? rooms : 0) - unpaid;

/** Whether one end is better than another by more than the rounding */
const beats = (value, other) => value > other + EPS * Math.max(1, Math.abs(other));

/**
 * What to buy next if nothing were bought after it: the purchase that leaves the most at the end. One that takes away
 * by itself is looked at with what it opens up, the room levels after it: together they can pay.
 * @returns {Generator<undefined, {order: Purchase[], run: Object, value: number}|null>} `run`: just after buying it
 */
function* bestSingle(world, run, purchases) {
    const trail = trailOf(world, run);
    const nothing = worthOf(world, trail.at(-1).run);
    let best = { value: nothing };
    for (const purchase of purchases) {
        if (isBought(run, purchase)) continue;
        let at = whenBuyable(world, trail, purchase);
        if (!at) continue;
        buy(world, at, purchase);
        const order = [purchase];
        let value = worthOf(world, runOut(world, copyRun(at)));
        yield;
        while (!beats(value, nothing)) {
            const next = purchases.find(({ after }) => after && after === order.at(-1).id);
            const then = next && whenBuyable(world, legsOf(world, at), next);
            if (!then) break;
            buy(world, then, next);
            order.push(next);
            at = then;
            value = worthOf(world, runOut(world, copyRun(at)));
            yield;
        }
        if (beats(value, best.value)) best = { order, run: at, value };
    }
    return best.order ? best : null;
}

/**
 * What to buy while saving for something, and in which places: each time the one that adds the most to the end.
 * @returns {Generator<undefined, {order: Purchase[], run: Object}>} The way there, the something last
 */
function* stonesTo(world, start, target, purchases) {
    let { order } = target;
    let { value, run } = target;
    for (;;) {
        let best = null;
        let from = start;
        for (let i = 0; i < order.length; i++) {
            const trail = trailOf(world, from);
            const next = whenBuyable(world, trail, order[i]);
            // Bought at once, so nothing can come before it
            if (next.t <= from.t + EPS) {
                buy(world, next, order[i]);
                from = next;
                continue;
            }
            for (const purchase of purchases) {
                if (order.includes(purchase) || isBought(start, purchase)) continue;
                let at = whenBuyable(world, trail, purchase);
                if (!at || at.t >= next.t - EPS) continue;
                buy(world, at, purchase);
                for (const other of order.slice(i)) {
                    at = whenBuyable(world, legsOf(world, at), other);
                    if (!at) break;
                    buy(world, at, other);
                }
                yield;
                if (!at) continue;
                const end = worthOf(world, runOut(world, copyRun(at)));
                if (beats(end, best?.value ?? value)) best = { at: i, purchase, value: end, run: at };
            }
            buy(world, next, order[i]);
            from = next;
        }
        if (!best) return { order, run };
        order = [...order.slice(0, best.at), best.purchase, ...order.slice(best.at)];
        ({ value, run } = best);
    }
}

/**
 * Go for what leaves the most at the end if nothing were bought after it, buying on the way whatever adds to that, and
 * start again from there until nothing adds anything.
 *
 * @param {World} world
 * @param {Object} start
 * @param {Purchase[]} purchases
 * @param {Object} [options]
 * @param {boolean} [options.stones] - False buys nothing on the way
 * @returns {Generator<undefined, Purchase[]>} The order
 */
export function* rollout(world, start, purchases, { stones = true } = {}) {
    let run = copyRun(start);
    const order = [];
    for (;;) {
        const target = yield* bestSingle(world, run, purchases);
        if (!target) return order;
        const way = stones ? yield* stonesTo(world, run, target, purchases) : target;
        order.push(...way.order);
        run = way.run;
    }
}

/**
 * The same plan with nothing in it that takes net worth away, and with neighbors swapped while that adds to it.
 * @param {World} world
 * @param {Object} start
 * @param {Purchase[]} plan
 * @returns {Generator<undefined, {order: Purchase[], value: number}>} `value`: net worth at the end, coins at the start
 *   included. Whatever cannot be bought before the end is out
 */
export function* tidy(world, start, plan) {
    // `stops[i]`: the account when the order's step `i` is up. A plan changed from there on is walked from there on
    const walked = function* (before, rest, stops) {
        const reached = [...stops];
        const order = [...before];
        let run = stops.at(-1);
        for (const purchase of rest) {
            const at = whenBuyable(world, legsOf(world, run), purchase);
            yield;
            if (!at) continue;
            buy(world, at, purchase);
            order.push(purchase);
            reached.push(at);
            run = at;
        }
        return { order, stops: reached, value: worthOf(world, runOut(world, copyRun(run))) };
    };
    let best = yield* walked([], plan, [copyRun(start)]);
    for (;;) {
        const from = best;
        const { order, stops } = from;
        for (let i = 0; i < order.length; i++) {
            const without = yield* walked(order.slice(0, i), order.slice(i + 1), stops.slice(0, i + 1));
            // Worth nothing is not worth buying
            if (!beats(best.value, without.value)) best = without;
            if (i === 0) continue;
            const rest = [order[i], order[i - 1], ...order.slice(i + 1)];
            const swapped = yield* walked(order.slice(0, i - 1), rest, stops.slice(0, i));
            if (beats(swapped.value, best.value)) best = swapped;
        }
        if (best === from) return { order: best.order, value: best.value };
    }
}

/**
 * The better of the two rules, tidied: searched with rough rates, compared on real ones.
 * @param {World} world
 * @param {Object} start
 * @param {Purchase[]} purchases
 * @returns {Generator<undefined, {order: Purchase[], rule: 'payback'|'rollout'|null}>} No order and no rule when
 *   neither ends above buying nothing
 */
export function* betterRule(world, start, purchases) {
    const rough = variantOf(world, { rough: true });
    const rules = [
        ['payback', yield* payback(rough, start, purchases)],
        ['rollout', yield* rollout(rough, start, purchases)],
    ];
    let best = { order: [], rule: null, value: worthOf(world, yield* walkOrder(world, start, [])) };
    for (const [rule, plan] of rules) {
        const { order, value } = yield* tidy(world, start, plan);
        if (order.length && beats(value, best.value)) best = { order, rule, value };
    }
    return { order: best.order, rule: best.rule };
}

/** With this many purchases or fewer, every order is walked */
export const EVERY_ORDER_LIMIT = 7;

/**
 * Every order of every subset.
 * @param {World} world
 * @param {Object} start
 * @param {Purchase[]} purchases - {@link EVERY_ORDER_LIMIT} or fewer, or this does not end in useful time
 * @param {(value: number, order: Purchase[]) => void} [onEnd] - Told each one's net worth
 * @returns {Generator<undefined, {order: Purchase[], nodes: number}>} The best, the shorter one of two equals
 */
export function* everyOrder(world, start, purchases, onEnd = () => {}) {
    let best = null;
    let nodes = 0;
    const walk = function* (run, order) {
        nodes++;
        const trail = trailOf(world, run);
        const value = worthOf(world, trail.at(-1).run);
        onEnd(value, order);
        if (!best || beats(value, best.value)) best = { value, order };
        yield;
        for (const purchase of purchases) {
            if (order.includes(purchase)) continue;
            const at = whenBuyable(world, trail, purchase);
            if (!at) continue;
            buy(world, at, purchase);
            yield* walk(at, [...order, purchase]);
        }
    };
    yield* walk(copyRun(start), []);
    return { order: best.order, nodes };
}
