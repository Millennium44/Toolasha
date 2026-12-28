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
 *   saleCapPerHour, countsUpgradeCrafts, salesPerHour?}`; see `skillingRates`. `salesPerHour`: the part of the gold
 *   that comes from sales, after tax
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
/** `capped`: a sale cap was there to apply. `guessedSales`: a price cut was taken off a profit for want of sales */
const newRates = () => ({ byAccount: new WeakMap(), byKey: new Map(), capped: false, guessedSales: false });
/** Levels between two readings of a rough world */
const ROUGH_STEP = 10;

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
    { hours, actionTypes, pricing = {}, otherPerDay = 0, cuts = [], sameAs = null }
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
        read: sameAs?.run === run ? sameAs.read : { rows: new Map(), labels: new Map(), sharedPrices: {}, calls: 0 },
        rates: newRates(),
        rough: false,
        purchases: new WeakMap(),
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

/** An action's gold under this world's sale prices and what the market takes */
function goldOf(world, row) {
    let gold = row.goldPerHour;
    if (world.saleCut) {
        // Without its sales, only the profit is there to cut. For a gathering skill that is the same thing
        const knowsSales = Number.isFinite(row.salesPerHour);
        if (!knowsSales) world.rates.guessedSales = true;
        gold -= world.saleCut * (knowsSales ? row.salesPerHour : Math.abs(gold));
    }
    if (Number.isFinite(row.saleCapPerHour)) {
        world.rates.capped = true;
        gold = Math.min(gold, row.saleCapPerHour);
    }
    return gold;
}

/**
 * What one skill makes at one level with an account's gear, drinks and rooms.
 * @param {World} world
 * @param {AccountState} account - Its own level of the skill is not looked at
 * @param {Object} skill - One of `world.skills`
 * @param {number} level
 * @returns {{actionHrid: string|null, gold: number, xp: number, known: boolean, unpriced: Array<Object>,
 *   countsUpgradeCrafts: boolean}} `known: false`: no action has a price, and gold and XP are left out, not nothing.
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
        if (!table) byKey.set(key, (table = { key, levels: [] }));
        tables.set(skill, table);
    }
    if (!table.levels[level]) {
        if (world.rough) fillRough(world, account, skill, table, level);
        else table.levels[level] = readRate(world, rowsAt(world, account, skill, table, level));
    }
    return table.levels[level];
}

/** What the adapter says of one skill at one level, asked once */
function rowsAt(world, account, skill, table, level) {
    const { rows, sharedPrices } = world.read;
    const key = `${level}\n${table.key}`;
    if (!rows.has(key)) {
        world.read.calls++;
        const held = account.skills[skill.skillHrid];
        const at = { ...account, skills: { ...account.skills, [skill.skillHrid]: { ...held, level } } };
        const read = world.run(() => world.adapters.rates(at, skill.actionType, { sharedPrices }));
        rows.set(key, packed(world.read.labels, read));
    }
    return unpacked(rows.get(key));
}

/** The figures of a row, in the order they are packed */
const FIGURES = ['goldPerHour', 'xpPerHour', 'salesPerHour', 'saleCapPerHour'];

/**
 * Rows as one list of numbers beside what they are numbers of, which most readings share. A plan reads tens of
 * thousands of accounts, and a production skill has two hundred actions: as objects that is a gigabyte.
 */
function packed(labels, rows) {
    const key = rows.map((row) => [row.actionHrid, row.known, row.countsUpgradeCrafts, row.unpriced]).join('|');
    if (!labels.has(key)) {
        const label = ({ actionHrid, requiredLevel, known, unpriced, countsUpgradeCrafts }) => ({
            actionHrid,
            requiredLevel,
            known,
            unpriced,
            countsUpgradeCrafts,
        });
        labels.set(key, rows.map(label));
    }
    const numbers = new Float64Array(rows.length * FIGURES.length);
    // Not a number is not 0: a missing figure stays missing
    rows.forEach((row, i) =>
        FIGURES.forEach((name, j) => (numbers[i * FIGURES.length + j] = Number.isFinite(row[name]) ? row[name] : NaN))
    );
    return { labels: labels.get(key), numbers };
}

const unpacked = ({ labels, numbers }) =>
    labels.map((label, i) => {
        const row = { ...label };
        FIGURES.forEach((name, j) => (row[name] = numbers[i * FIGURES.length + j]));
        return row;
    });

/**
 * The best action at each level between two readings, from the readings on both sides, or from the two above for an
 * action that starts between.
 */
function fillRough(world, account, skill, table, level) {
    const low = Math.floor(level / ROUGH_STEP) * ROUGH_STEP;
    const at = (steps) => {
        const from = Math.max(1, low + steps * ROUGH_STEP);
        const rows = rowsAt(world, account, skill, table, from).filter(isPriced);
        return { from, rows: new Map(rows.map((row) => [row.actionHrid, row])) };
    };
    const near = [at(0), at(1)];
    const late = [...near[1].rows.keys()].some((hrid) => !near[0].rows.has(hrid));
    const far = late ? [near[1], at(2)] : near;
    const lines = [...near[1].rows.keys()].map((actionHrid) => {
        const started = near[0].rows.has(actionHrid);
        const [a, b] = started ? near : far;
        const [first, second] = [a.rows.get(actionHrid), b.rows.get(actionHrid) ?? a.rows.get(actionHrid)];
        const gold = goldOf(world, first);
        const span = b.from - a.from;
        return {
            actionHrid,
            from: a.from,
            starts: started ? 0 : first.requiredLevel,
            gold,
            goldStep: (goldOf(world, second) - gold) / span,
            xp: first.xpPerHour,
            xpStep: (second.xpPerHour - first.xpPerHour) / span,
        };
    });
    for (let each = low; each < low + ROUGH_STEP; each++) {
        const rate = { actionHrid: null, gold: 0, xp: 0, known: false };
        for (const line of lines) {
            if (line.starts > each) continue;
            const gold = line.gold + line.goldStep * (each - line.from);
            if (rate.known && gold <= rate.gold) continue;
            const xp = line.xp + line.xpStep * (each - line.from);
            Object.assign(rate, { actionHrid: line.actionHrid, gold, xp, known: true });
        }
        table.levels[each] = rate;
    }
}

const isPriced = (row) => row.known && Number.isFinite(row.goldPerHour);

function readRate(world, rows) {
    const rate = {
        actionHrid: null,
        gold: 0,
        xp: 0,
        known: false,
        unpriced: [],
        countsUpgradeCrafts: false,
    };
    for (const row of rows) {
        if (row.countsUpgradeCrafts) rate.countsUpgradeCrafts = true;
        if (!isPriced(row)) {
            rate.unpriced.push({ actionHrid: row.actionHrid, items: row.unpriced || [] });
            continue;
        }
        const gold = goldOf(world, row);
        if (rate.known && gold <= rate.gold) continue;
        Object.assign(rate, { actionHrid: row.actionHrid, gold, xp: row.xpPerHour, known: true });
    }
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

const copyRun = (run) => ({
    ...run,
    levels: new Map(run.levels),
    counted: new Map(run.counted),
    bought: [...run.bought],
    points: run.points && [...run.points],
});

const levelOf = (run, skillHrid) => run.levels.get(skillHrid)?.level ?? run.account.skills[skillHrid]?.level ?? 1;

/** The level a requirement is held against. The total rises with every planned level gained */
function heldLevel(run, skillHrid) {
    if (skillHrid !== '/skills/total_level') return levelOf(run, skillHrid);
    let total = run.account.skills[skillHrid]?.level ?? 1;
    for (const [hrid, { level }] of run.levels) total += level - (run.account.skills[hrid]?.level ?? 1);
    return total;
}

const meets = (run, requires) => (requires || []).every(({ skillHrid, level }) => heldLevel(run, skillHrid) >= level);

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
    for (const { skillHrid, xp } of flow.rows) {
        const held = run.levels.get(skillHrid);
        const total = held.xp + xp * hours;
        let { level } = held;
        const table = world.adapters.levelXp;
        while (xp > 0 && table[level + 1] !== undefined && total >= table[level + 1] * (1 - 1e-12) - EPS) level++;
        if (level !== held.level) leveled = true;
        run.levels.set(skillHrid, { level, xp: level === held.level ? total : Math.max(total, table[level]) });
    }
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
 * The walk to the end with nothing bought, as the stretches in which nothing changes. Every purchase looked at from
 * the same point starts somewhere on it, so it is walked once.
 * @returns {Array<{run: Object, flow: Object, hours: number}>} The last one is the end, 0 hours long
 */
export function trailOf(world, run) {
    const trail = [];
    const at = copyRun(run);
    while (at.t < world.end - EPS) {
        const flow = flowOf(world, at);
        const change = nextChange(world, at, flow);
        const hours = Math.min(world.end - at.t, change);
        trail.push({ run: copyRun(at), flow, hours });
        pass(world, at, flow, hours, change <= hours + EPS);
    }
    at.t = world.end;
    trail.push({ run: at, flow: flowOf(world, at), hours: 0 });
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

/**
 * What a purchase does to this account, given the coins and the levels for it: worked out once an account.
 * @returns {{outcome: Object, account: AccountState|null}} `account` null when time would not make it possible
 */
function purchaseIn(world, account, purchase) {
    let known = world.purchases.get(account);
    if (!known) world.purchases.set(account, (known = new Map()));
    let row = known.get(purchase);
    if (!row) {
        const able = { ...account, coins: Number.MAX_SAFE_INTEGER };
        const free = purchase.requires?.length ? { ...purchase, requires: [] } : purchase;
        const outcome = purchaseOutcome(able, free);
        const { coins, skills } = account;
        row = { outcome, account: outcome.problem ? null : { ...applyPurchase(able, free), coins, skills } };
        known.set(purchase, row);
    }
    return row;
}

/**
 * The first moment on a trail at which a purchase can be paid for and used.
 * @returns {Object|null} A run of its own standing there; null when that does not come
 */
export function whenBuyable(world, trail, purchase) {
    for (const { run, flow, hours } of trail) {
        if (!meets(run, purchase.requires)) continue;
        const { outcome, account } = purchaseIn(world, run.account, purchase);
        if (!account) return null;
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
    const { outcome, account } = purchaseIn(world, run.account, purchase);
    run.account = account;
    run.coins -= outcome.netCost;

    // What left the account was worth something too: only the price paid beyond that is spent
    const unitPrice = new Map(purchase.cost.lines.map((line) => [line.itemHrid, line.unitPrice]));
    let given = 0;
    for (const piece of outcome.used) {
        const value = run.counted.get(pieceKey(piece)) ?? saleValue(world, piece) ?? unitPrice.get(piece.itemHrid) ?? 0;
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
    run.bought.push({
        id: purchase.id,
        at: run.t,
        netCost: outcome.netCost,
        resale,
        used: outcome.used,
        sold: outcome.sold,
        kept: outcome.kept,
    });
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
        const at = whenBuyable(world, trailOf(world, run), purchase);
        yield;
        if (!at) continue;
        buy(world, at, purchase);
        run = at;
    }
    return runOut(world, run);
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
            const { outcome, account } = purchaseIn(world, run.account, purchase);
            if (!account) continue;
            const { netCost } = outcome;
            const wait = netCost <= run.coins ? 0 : income > 0 ? (netCost - run.coins) / income : Infinity;
            if (run.t + wait >= world.end - EPS) continue;
            const gain = goldPerHour(world, run, account) - now;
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
const worthOf = ({ coins, gear, rooms, unpaid }) => coins + gear + rooms - unpaid;

/** Whether one end is better than another by more than the rounding */
const beats = (value, other) => value > other + EPS * Math.max(1, Math.abs(other));

/**
 * What to buy next if nothing were bought after it: the purchase that leaves the most at the end.
 * @returns {Generator<undefined, {purchase: Purchase, run: Object, value: number}|null>} `run`: just after buying it
 */
function* bestSingle(world, run, purchases) {
    const trail = trailOf(world, run);
    let best = { value: worthOf(trail.at(-1).run) };
    for (const purchase of purchases) {
        if (isBought(run, purchase)) continue;
        const at = whenBuyable(world, trail, purchase);
        if (!at) continue;
        buy(world, at, purchase);
        const value = worthOf(runOut(world, copyRun(at)));
        if (beats(value, best.value)) best = { purchase, run: at, value };
        yield;
    }
    return best.purchase ? best : null;
}

/**
 * What to buy while saving for something, and in which places: each time the one that adds the most to the end.
 * @returns {Generator<undefined, {order: Purchase[], run: Object}>} The way there, the something last
 */
function* stonesTo(world, start, target, purchases) {
    let order = [target.purchase];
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
                    at = whenBuyable(world, trailOf(world, at), other);
                    if (!at) break;
                    buy(world, at, other);
                }
                yield;
                if (!at) continue;
                const end = worthOf(runOut(world, copyRun(at)));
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
        const way = stones
            ? yield* stonesTo(world, run, target, purchases)
            : { order: [target.purchase], run: target.run };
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
    const walked = function* (tried) {
        const run = yield* walkOrder(world, start, tried);
        const bought = new Set(run.bought.map(({ id }) => id));
        return { order: tried.filter(({ id }) => bought.has(id)), value: worthOf(run) };
    };
    let best = yield* walked(plan);
    for (;;) {
        const { order } = best;
        const from = best;
        for (let i = 0; i < order.length; i++) {
            const without = yield* walked(order.toSpliced(i, 1));
            // Worth nothing is not worth buying
            if (!beats(best.value, without.value)) best = without;
            if (i === 0) continue;
            const swapped = yield* walked(order.toSpliced(i - 1, 2, order[i], order[i - 1]));
            if (beats(swapped.value, best.value)) best = swapped;
        }
        if (best === from) return best;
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
    let best = { order: [], rule: null, value: worthOf(yield* walkOrder(world, start, [])) };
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
        const value = worthOf(trail.at(-1).run);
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
