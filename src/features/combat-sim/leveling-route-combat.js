/**
 * Combat leveling route: which zone, tier and charm from which level to which, to a combat goal.
 *
 * {@link combatRoute} takes an account state and a goal, simulates along the way there and gives the stages back.
 * Nothing is drawn here and nothing is saved.
 *
 * ## What makes it a small search
 *
 * A kill's XP goes to the skills by shares the weapon and the charm fix (`combatExperienceShares`), and a charm
 * changes no blow. So a zone decides how long a stretch takes and not which levels it leads through, and a charm
 * decides the levels and not the time a fight takes. The way is worked out from the charms alone ({@link routePath});
 * after that each level asks one question, which zone gives the most XP there, whichever skill it goes to.
 *
 * ## How it goes
 *
 * 1. Each charm's shares, from one fight.
 * 2. The way, cut into steps of at most {@link GRID_LEVELS} levels of whichever skill rises most.
 * 3. The zones and tiers at each point between the steps ({@link screen}).
 * 4. Between two points a straight line. Level by level the zone stays, today's first of all, unless another is ahead
 *    by more than the noise of both ({@link pickZones}).
 * 5. The zones picked and today's are simulated again with fresh seeds and picked again from those: the best of many
 *    noisy rows looks better than it is. The hours quoted are the fresh ones'.
 * 6. Today's zone and charm on their own way to the goal, with the same seeds. The route is better only when it is
 *    ahead of that by more than the noise.
 *
 * ## What it does not do
 *
 * It never trains one skill to be quicker at another, so a route with a detour may beat it. Gear, food and abilities
 * stay as they are. Solo only, like every rate of `route-stage-rates.js`.
 *
 * @typedef {import('../../utils/account-state.js').AccountState} AccountState
 * @typedef {import('../../utils/account-state.js').Piece} Piece
 *
 * @typedef {'done'|'reached'|'above_cap'|'not_trained'|'nothing_clears'|'too_deadly'|'unpriced'|'failed'|'stopped'|
 *   'character_changed'} RouteStatus `not_trained`: no charm gives this weapon XP in the skill. `nothing_clears`,
 *   `too_deadly` (every zone is over the player's deaths), `unpriced` (`coins` only: no zone's coins are known) and
 *   `failed`: from `reached` on no zone is on offer; the stages up to there stand. `stopped`: the stages found so far,
 *   not `confirmed`, with no verdict
 *
 * @typedef {'better'|'tie'|'worse'|'same'|'only_route'|'stay_unknown'|'no_baseline'} Verdict
 *   Against staying in today's zone and charm. `same`: the route is to stay. `only_route`: staying never gets there, or
 *   is over the player's deaths. `stay_unknown`: today's zone has no figures to compare with
 */

import marketAPI from '../../api/marketplace.js';
import dataManager from '../../core/data-manager.js';
import { expiringWithin, withLevel } from '../../utils/account-state.js';
import {
    COMBAT_SKILLS,
    DOUBLED_SKILLS,
    OFFENSE_SKILLS,
    bestDoubled,
    bestOffense,
    combatLevel,
    fractionalLevelOf,
} from '../../utils/combat-level.js';
import { capProfitRate } from '../../utils/liquidity-cap.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { buildGameDataPayload } from './combat-sim-adapter.js';
import { runSimulation } from './combat-sim-runner.js';
import { MIN_HOURS, stageFights, stageKey, stageRates } from './route-stage-rates.js';

const COMBAT = '/action_types/combat';
const CHARM_SLOT = '/item_locations/charm';
const CHARM_TYPE = '/equipment_types/charm';
const COIN = '/items/coin';

/**
 * Levels the fastest skill gains between two simulated points; a straight line held to within 1% over 10, not over 20
 */
const GRID_LEVELS = 10;
/** A charm is bought for this much more of what it is wanted for than the best one held gives, or not at all */
const BUY_GAIN = 0.01;
/** Of the charms within this much of the best on sale, the cheapest */
const BUY_SLACK = 0.005;
/** Levels a bought charm has to serve; one that is replaced sooner is not bought */
const BUY_LEVELS = 3;
/** The least noise a figure of two seeds is taken to have, as a share of it: two seeds can agree by luck */
const MIN_NOISE = 0.005;
/** For the most coins: how quick a zone has to be next to the quickest */
const MIN_SPEED = 0.5;
/** A zone this much short of it at one point is still looked at: it may be quick enough half way to the next */
const SPEED_SLACK = 0.2;
/** How long today's zone is followed when it is slower, in times the route's hours */
const STAY_FACTOR = 1.5;
/** Zones tried for the fight the charms' shares are read from */
const SHARE_TRIES = 5;
/** Other zones named beside a stage */
const RIVALS = 3;
/** Older than this, a route says so; the planner's own limit for a combat run (`combat-rates.js`) */
const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The tier every zone is first asked at */
const START_TIER = 2;
/** A tier this much behind the best one of its zone is past the zone's peak */
const CLIMB_SLACK = 0.02;
/** A row this much behind the best of a point is not looked at at the next one */
const NEAR = 0.12;
/** The same for one over the player's deaths, which gains more from a few levels: it also stops dying */
const NEAR_DEADLY = 0.24;
/** A row this much behind the best of a point, by one seed, gets no second; one seed is off by about 1% */
const CLOSE = 0.05;
/** The same for a `thorough` run */
const CLOSE_THOROUGH = 0.1;

/** An error a caller can tell by its `problem` */
function refused(message, problem) {
    const error = new Error(`[CombatRoute] ${message}`);
    error.problem = problem;
    return error;
}

const pieceKey = (piece) => `${piece.itemHrid}|${piece.enhancementLevel || 0}`;

// --- The way -------------------------------------------------------------------------------------------------------

/** The dust is for XP added up in pieces, which ends a hair short of a level */
const levelAt = (xp, table) => Math.floor(fractionalLevelOf(xp, table) + 1e-9);
const levelsOf = (xp, table) => Object.fromEntries(COMBAT_SKILLS.map((name) => [name, levelAt(xp[name], table)]));

/** The level a goal counts */
const goalLevel = (goal, levels) => (goal.skill ? levels[goal.skill] : combatLevel(levels).level);

/**
 * What a level of each skill is worth to the goal. One set for a skill. For a combat level one for each skill that
 * could carry the doubled term with each that could fill the offense slot: the formula takes the best of them, so
 * whichever is leveled for it, the combat level is at least what that set adds up to.
 */
function goalWeights(goal, levels) {
    if (goal.skill) return [{ [goal.skill]: 1 }];
    const flat = { stamina: 0.1, intelligence: 0.1, attack: 0.1, defense: 0.1 };
    const sets = DOUBLED_SKILLS.flatMap((lead) =>
        OFFENSE_SKILLS.map((offense) => {
            const weights = { ...flat, [offense]: 0.1 };
            weights[lead] = (weights[lead] || 0) + 0.5;
            return weights;
        })
    );
    // The set in force first, which wins a draw
    const now = { ...flat, [bestOffense(levels).skill]: 0.1 };
    now[bestDoubled(levels).skill] = (now[bestDoubled(levels).skill] || 0) + 0.5;
    return [now, ...sets];
}

const meets = (charm, levels) => charm.requires.every(({ skill, level }) => levels[skill] >= level);

/** One way to the goal under one set of weights; null when no charm moves anything the set counts */
function walkPath({ xp, goal, charms, table, budget }, weights) {
    const cap = table.length - 1;
    const slices = [];
    const held = charms.filter((charm) => charm.cost === 0);
    let sale = charms.filter((charm) => charm.cost > 0);
    let left = budget;
    /** Charms that would have gone on, had the ones bought before them not taken the money */
    const short = new Set();
    let now = { ...xp };
    let levels = levelsOf(now, table);
    /** What an hour's worth of fighting adds to the goal in this charm, from where the skills stand */
    const worth = (charm) =>
        Object.entries(weights).reduce((sum, [name, weight]) => {
            const span = table[levels[name] + 1] - table[levels[name]];
            return levels[name] < cap ? sum + (weight * (charm.shares[name] || 0)) / span : sum;
        }, 0);
    const best = (list) =>
        list.reduce((top, charm) => {
            const value = worth(charm);
            return value > (top?.value ?? 0) * (1 + 1e-9) ? { charm, value } : top;
        }, null);

    while (goalLevel(goal, levels) < goal.level) {
        let pick = best(held.filter((charm) => meets(charm, levels)));
        const open = sale.filter((charm) => charm.cost <= left && meets(charm, levels));
        const top = best(open);
        if (top && top.value >= (pick?.value ?? 0) * (1 + BUY_GAIN)) {
            const near = open.filter((charm) => worth(charm) >= top.value * (1 - BUY_SLACK));
            const charm = near.reduce((cheap, each) => (each.cost < cheap.cost ? each : cheap));
            left -= charm.cost;
            held.push(charm);
            sale = sale.filter((each) => each !== charm);
            pick = { charm, value: worth(charm) };
        }
        if (!pick) return null;
        const missed = best(sale.filter((each) => each.cost > left && each.cost <= budget && meets(each, levels)));
        if (missed && missed.value >= pick.value * (1 + BUY_GAIN)) short.add(missed.charm);
        const { charm } = pick;
        // To the next whole level of the skill this charm moves the goal with
        const [main] = Object.keys(weights)
            .filter((name) => levels[name] < cap && charm.shares[name] > 0)
            .map((name) => [
                name,
                (weights[name] * charm.shares[name]) / (table[levels[name] + 1] - table[levels[name]]),
            ])
            .reduce((a, b) => (b[1] > a[1] ? b : a));
        const fightXp = (table[levels[main] + 1] - now[main]) / charm.shares[main];
        const from = now;
        now = Object.fromEntries(COMBAT_SKILLS.map((name) => [name, from[name] + fightXp * (charm.shares[name] || 0)]));
        now[main] = table[levels[main] + 1];
        levels = levelsOf(now, table);
        slices.push({ charm, fightXp, from, to: now });
    }
    return { slices, fightXp: slices.reduce((sum, slice) => sum + slice.fightXp, 0), short: [...short] };
}

/**
 * The levels on the way to the goal: which charm is on over which stretch. The zone is not asked: a kill's XP goes to
 * the skills by shares that the weapon and the charm fix, so a zone decides how long the way takes and not where it
 * goes.
 */
export function routePath(input) {
    let charms = input.charms;
    const start = levelsOf(input.xp, input.table);
    for (;;) {
        const paths = goalWeights(input.goal, start)
            .map((weights) => walkPath({ ...input, charms }, weights))
            .filter(Boolean);
        if (!paths.length) return null;
        const path = paths.reduce((a, b) => (b.fightXp < a.fightXp * (1 - 1e-9) ? b : a));
        const served = (charm) => path.slices.filter((slice) => slice.charm === charm).length;
        const wasted = charms.filter((charm) => charm.cost > 0 && served(charm) > 0 && served(charm) < BUY_LEVELS);
        if (!wasted.length) return path;
        charms = charms.filter((charm) => !wasted.includes(charm));
    }
}

/** The slices cut into stretches of at most {@link GRID_LEVELS} levels of whichever skill rises most */
export function gridOf(slices, table) {
    const fractional = (xp) => COMBAT_SKILLS.map((name) => fractionalLevelOf(xp[name], table));
    const steps = [];
    let first = 0;
    let base = slices.length ? fractional(slices[0].from) : null;
    slices.forEach((slice, index) => {
        const rise = Math.max(...fractional(slice.to).map((level, at) => level - base[at]));
        if (rise > GRID_LEVELS + 1e-6 && index > first) {
            steps.push(slices.slice(first, index));
            first = index;
            base = fractional(slice.from);
        }
    });
    if (slices.length) steps.push(slices.slice(first));
    return steps;
}

/**
 * The slices of one step with those of each charm together, `first` before the others, unless that puts one on too soon
 */
function byCharm(slices, first, table) {
    const order = [...new Set([first?.focus, ...slices.map(({ charm }) => charm.focus)])];
    const sorted = order.flatMap((focus) => slices.filter(({ charm }) => charm.focus === focus));
    let from = slices[0].from;
    const moved = sorted.map((slice, index) => {
        const to =
            index === sorted.length - 1
                ? slices.at(-1).to
                : Object.fromEntries(
                      COMBAT_SKILLS.map((name) => [name, from[name] + slice.fightXp * (slice.charm.shares[name] || 0)])
                  );
        const next = { ...slice, from, to };
        from = to;
        return next;
    });
    return moved.every(({ charm, from: xp }) => meets(charm, levelsOf(xp, table))) ? moved : slices;
}

/** The state at a point of the way */
export function stateAt(state, xp, table) {
    return COMBAT_SKILLS.reduce(
        (next, name) => withLevel(next, `/skills/${name}`, levelAt(xp[name], table), xp[name]),
        state
    );
}

// --- Charms --------------------------------------------------------------------------------------------------------

/** What a shop asks for the item in coins alone; null when none sells it */
function shopCost(itemHrid) {
    const lines = Object.values(dataManager.getInitClientData()?.shopItemDetailMap || {});
    const line = lines.find((row) => row.itemHrid === itemHrid && row.costs?.length === 1);
    return line?.costs[0].itemHrid === COIN ? line.costs[0].count : null;
}

/** What a charm costs to buy at that level; null when nobody asks a price for it. An estimate is not an offer */
function charmCost(state, { itemHrid, enhancementLevel = 0 }, detail) {
    const shop = enhancementLevel === 0 ? shopCost(itemHrid) : null;
    if (shop > 0) return shop;
    // Without a market an Iron Cow has the shop alone
    if (String(state.gameMode || '').includes('ironcow') || detail.isTradable !== true) return null;
    const quote = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy', enhancementLevel });
    return quote.price > 0 && !quote.estimated ? quote.price : null;
}

/**
 * The charms a route may put on: the one worn, none, those owned, and those on sale.
 * @returns {{charms: Array<Object>, refused: Array<Object>}} `refused` names each charm left out and why
 */
function offeredCharms(state, { goal, charms: asked, mayBuy }, gameData) {
    const worn = state.kits[COMBAT].equipment[CHARM_SLOT] ?? null;
    const owned = new Set(state.items?.filter((item) => item.count > 0).map(pieceKey));
    const focusOf = (piece) =>
        gameData.itemDetailMap[piece?.itemHrid]?.equipmentDetail?.combatStats?.focusTraining?.split('/').pop() ?? null;
    const free = { owned: true, cost: 0, requires: [] };
    const charms = new Map([['worn', { ...free, piece: worn, worn: true, focus: focusOf(worn) }]]);
    if (worn) charms.set('none', { ...free, piece: null, worn: false, focus: null });
    const refused = new Map();
    const refuse = (piece, why, more) => {
        const key = `${piece.itemHrid}|${why}`;
        // The cheapest of a charm's levels speaks for it
        if (!refused.has(key) || more?.cost < refused.get(key).cost) refused.set(key, { ...piece, why, ...more });
    };

    const offer = (piece) => {
        const detail = gameData.itemDetailMap[piece.itemHrid];
        const {
            type,
            combatStats = {},
            combatEnhancementBonuses = {},
            levelRequirements,
        } = detail?.equipmentDetail || {};
        const focus = focusOf(piece);
        if (type !== CHARM_TYPE || !COMBAT_SKILLS.includes(focus)) return asked && refuse(piece, 'not_a_charm');
        if (!asked && goal.skill && focus !== goal.skill) return null;
        // The way is worked out on every charm giving the same fight
        const stats = Object.keys({ ...combatStats, ...combatEnhancementBonuses });
        const xpOnly = stats.every((stat) => stat === 'focusTraining' || /^(?!combat).+Experience$/.test(stat));
        if (!xpOnly) return refuse(piece, 'changes_fight');
        const requires = (levelRequirements || []).map(({ skillHrid, level }) => ({
            skill: skillHrid.split('/').pop(),
            level,
        }));
        const others = requires.filter(({ skill }) => !COMBAT_SKILLS.includes(skill));
        if (others.some(({ skill, level }) => !(state.skills[`/skills/${skill}`]?.level >= level))) {
            return refuse(piece, 'level');
        }
        const mine = owned.has(pieceKey(piece));
        const cost = mine ? 0 : charmCost(state, piece, detail);
        if (cost === null) return refuse(piece, 'no_price');
        if (!mine && !mayBuy) return refuse(piece, 'not_bought', { cost });
        return charms.set(pieceKey(piece), {
            piece: { itemHrid: piece.itemHrid, enhancementLevel: piece.enhancementLevel || 0 },
            worn: false,
            focus,
            owned: mine,
            cost,
            requires: requires.filter(({ skill }) => COMBAT_SKILLS.includes(skill)),
        });
    };

    const listed = marketAPI.marketData || {};
    const every = Object.entries(gameData.itemDetailMap)
        .filter(([, detail]) => detail?.equipmentDetail?.type === CHARM_TYPE)
        .flatMap(([itemHrid]) =>
            [...new Set([0, ...Object.keys(listed[itemHrid] || {}).map(Number)])].map((enhancementLevel) => ({
                itemHrid,
                enhancementLevel,
            }))
        );
    const held = (state.items || []).filter((item) => item.count > 0);
    for (const piece of asked ?? [...held, ...every]) {
        if (worn && pieceKey(piece) === pieceKey(worn)) continue;
        // Everything else held is no charm, which is not worth a word
        if (!asked && gameData.itemDetailMap[piece.itemHrid]?.equipmentDetail?.type !== CHARM_TYPE) continue;
        offer(piece);
    }
    // A charm that can be had at some level, or was turned down for something else, is not one without a price
    const left = [...refused.values()];
    const had = new Set(
        [...[...charms.values()].map(({ piece }) => piece), ...left.filter(({ why }) => why !== 'no_price')].map(
            (piece) => piece?.itemHrid
        )
    );
    return {
        charms: [...charms.values()],
        refused: left.filter(({ itemHrid, why }) => why !== 'no_price' || !had.has(itemHrid)),
    };
}

// --- One run -------------------------------------------------------------------------------------------------------

const placeKey = ({ zoneHrid, difficultyTier }) => `${zoneHrid}|${difficultyTier}`;
const placeOf = (key) => ({ zoneHrid: key.split('|')[0], difficultyTier: Number(key.split('|')[1]) });

/** Thrown to leave a run early; caught by {@link combatRoute} alone */
class RouteEnd extends Error {
    constructor(status, detail = {}) {
        super(status);
        Object.assign(this, { status, detail });
    }
}

/**
 * What the fights of a state depend on, as text, whenever it was read. The buffs are written out, which `stageKey`
 * leaves to the time of reading: a character read again unchanged has the same fights.
 */
function contentKey(state) {
    const { expiring: _expiring, talismanBonuses: _bonuses, mooPassEndsAt: _ends, ...buffs } = state.ambient || {};
    return `${stageKey({ ...state, takenAt: 0 })}\n${JSON.stringify(buffs)}`;
}

/** The fights of a run, each fought once, and the rows they make at the prices the run began with */
function createLooks({ gameData, hours, signal, kept, deps, isCurrent, onFight }) {
    const priceCache = new Map();
    const lost = new Map();
    const unmeasured = new Set();
    const warnings = new Set();
    let fought = 0;
    /** Not every row takes one: the charms of a zone share a fight */
    const simulate = async (...given) => {
        const result = await deps.runSimulation(...given);
        fought++;
        return result;
    };

    const check = () => {
        if (!isCurrent()) throw new RouteEnd('character_changed');
        if (signal?.aborted) throw new RouteEnd('stopped');
    };
    const of = (map, state) => {
        const key = contentKey(state);
        if (!map.has(key)) map.set(key, new Map());
        return map.get(key);
    };

    /** Fight what is not known yet, and give the rows; `charms` gives a row a charm in place of a zone */
    async function look(state, choices, seeds) {
        check();
        const known = of(kept, state);
        const failed = of(lost, state);
        const idOf = (choice, seed) =>
            `${placeKey(choice)}|${choice.charm === undefined ? '' : JSON.stringify(choice.charm)}|${seed}|${hours}`;
        for (const seed of seeds) {
            const missing = choices.filter((each) => !known.has(idOf(each, seed)) && !failed.has(idOf(each, seed)));
            if (!missing.length) continue;
            const stage = await deps.stageFights(
                state,
                missing,
                { hours, seeds: [seed], gameData, signal, onProgress: () => onFight(fought) },
                { ...deps, runSimulation: simulate }
            );
            stage.warnings?.forEach((warning) => warnings.add(warning));
            for (const [index, { status, reason, runs }] of stage.fights.entries()) {
                const map = status === 'ok' || status === 'cannot_clear' ? known : failed;
                if (status !== 'stopped') map.set(idOf(missing[index], seed), { status, reason, run: runs[0] });
            }
            check();
            // Stopped from elsewhere
            if (stage.status === 'stopped') throw new RouteEnd('stopped');
        }
        const fights = choices.map((choice) => {
            const each = seeds.map((seed) => known.get(idOf(choice, seed)) ?? failed.get(idOf(choice, seed)));
            const bad = each.find(({ status }) => status !== 'ok' && status !== 'cannot_clear');
            const stuck = each.find(({ status }) => status === 'cannot_clear');
            const { status, reason } = bad ?? stuck ?? each[0];
            return { ...choice, status, reason, runs: bad ? [] : each.map(({ run }) => run) };
        });
        const rows = deps.stageRates({ characterId: state.characterId, fights }, { gameData, priceCache });
        return rows.map((row) => ({ ...row, key: placeKey(row), seeds: seeds.length }));
    }

    /** What the market takes of the drops: `coins.limited`, and what it does not take is named */
    async function limit(row) {
        if (!row.coins?.known || row.coins.limited !== undefined) return;
        const coins = { ...row.coins, limited: row.coins.perHour, limitedBy: [], unmeasured: [] };
        for (const sold of row.coins.sells) {
            if (!(sold.revenuePerHour > 0)) continue;
            if (!unmeasured.has(sold.itemHrid)) {
                const taken = await deps.capProfitRate({ goldPerHour: sold.revenuePerHour, sells: [sold] });
                check();
                if (taken.unmeasured?.length) unmeasured.add(sold.itemHrid);
                if (taken.capped) {
                    coins.limited -= sold.revenuePerHour - taken.goldPerHour;
                    coins.limitedBy.push(sold.itemHrid);
                }
            }
            if (unmeasured.has(sold.itemHrid)) coins.unmeasured.push(sold.itemHrid);
        }
        row.coins = coins;
    }

    return { look, limit, warnings, fought: () => fought };
}

// --- Which zone where ----------------------------------------------------------------------------------------------

const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? sorted[sorted.length >> 1] : 0;
};
const between = (a, b, at) => a + (b - a) * at;
const add = (list, read) => list.reduce((sum, each) => sum + read(each), 0);

/** How far apart the seeds of a typical row of a point were, as a share of its figure */
function typicalNoise(rows, read) {
    const shares = rows
        .map(read)
        .filter((figure) => figure && figure.spread !== null && Math.abs(figure.perHour) > 0)
        .map((figure) => figure.spread / Math.abs(figure.perHour));
    return Math.max(MIN_NOISE, median(shares));
}

/** The noise of every row of a point: its own seeds' spread, or the typical one where two seeds happened to agree */
function setNoise(table) {
    const rows = [...table.values()].filter((row) => row.status === 'ok');
    const speed = typicalNoise(rows, (row) => row.totalXp);
    const coins = typicalNoise(
        rows.filter((row) => row.coins.known),
        (row) => row.coins
    );
    for (const row of rows) {
        row.noise = {
            speed: Math.max(row.totalXp.spread ?? 0, speed * row.totalXp.perHour),
            coins: Math.max(row.coins.spread ?? 0, coins * Math.abs(row.coins.limited ?? row.coins.perHour ?? 0)),
        };
    }
    return table;
}

/**
 * What a zone makes over one slice, on a straight line between the points either side. Null when it does not clear the
 * zone at both: a line has to have two ends.
 */
function onSlice(before, after, at) {
    if (before?.status !== 'ok' || after?.status !== 'ok') return null;
    const known = before.coins.limited != null && after.coins.limited != null;
    return {
        speed: between(before.totalXp.perHour, after.totalXp.perHour, at),
        speedNoise: between(before.noise.speed, after.noise.speed, at),
        deaths: between(before.deaths.perHour, after.deaths.perHour, at),
        encounters: between(before.encounters.perHour, after.encounters.perHour, at),
        coins: known ? between(before.coins.limited, after.coins.limited, at) : null,
        coinsNoise: known ? between(before.noise.coins, after.noise.coins, at) : null,
    };
}

/** What `key` makes over the slice of a pick */
const figuresAt = (tables, { step, at, key }) => onSlice(tables[step]?.get(key), tables[step + 1]?.get(key), at);

/** What a run goes by: how it ranks zones, and which it may not offer */
function rulesOf({ objective, maxDeathsPerHour }) {
    const value = objective === 'coins' ? 'coins' : 'speed';
    const noise = `${value}Noise`;
    const tooDeadly = (deaths) => maxDeathsPerHour !== null && deaths > maxDeathsPerHour;
    return {
        coins: objective === 'coins',
        value: (figures) => figures[value],
        /** Whether `a` is ahead of `b` by more than both their noises */
        beats: (a, b) => a[value] - b[value] > a[noise] + b[noise],
        noise: (figures) => figures[noise],
        tooDeadly,
        /** The zones on offer over a slice, best first */
        offered(entries) {
            const open = entries.filter(([, figures]) => figures && figures.speed > 0 && !tooDeadly(figures.deaths));
            const fastest = Math.max(0, ...open.map(([, figures]) => figures.speed));
            return open
                .filter(
                    ([, figures]) =>
                        value === 'speed' || (figures.coins !== null && figures.speed >= fastest * MIN_SPEED)
                )
                .sort(([, a], [, b]) => b[value] - a[value]);
        },
    };
}

/**
 * The zone over each slice of the way: the one before, or `today` at first, unless another is ahead of it by more than
 * the noise. A zone other than today's that a later one could have stood in for from its start is left out, so that two
 * tied zones do not make two stages.
 * @param {Array<{slices: Array<Object>, at: number[]}>} steps
 * @param {Array<Map<string, Object>>} tables - The rows at each point, one more than there are steps
 * @param {Function} [allowed] - Whether a zone may be picked over a step
 * @returns {Array<{key: string, figures: Object, step: number, slice: Object}>} One a slice, up to the first over which
 *   no zone is on offer
 */
function pickZones(steps, tables, rules, today, allowed = () => true) {
    const picks = [];
    const seen = [];
    let key = today;
    walk: for (const [step, { slices, at }] of steps.entries()) {
        if (!tables[step + 1]) break;
        for (const [index, slice] of slices.entries()) {
            const entries = [...tables[step]].map(([each, row]) => [
                each,
                allowed(step, each) ? onSlice(row, tables[step + 1].get(each), at[index]) : null,
            ]);
            const offered = rules.offered(entries);
            if (!offered.length) break walk;
            const [best] = offered;
            const now = offered.find(([each]) => each === key);
            const [pick, figures] = now && !rules.beats(best[1], now[1]) ? now : best;
            key = pick;
            picks.push({ key, figures, step, slice, at: at[index] });
            seen.push(new Map(offered));
        }
    }
    for (let end = picks.length - 1; end > 0; end--) {
        const later = picks[end].key;
        const earlier = picks[end - 1].key;
        if (earlier === later || earlier === today) continue;
        let first = end - 1;
        while (first > 0 && picks[first - 1].key === earlier) first--;
        const stands = (index) => seen[index].has(later) && !rules.beats(picks[index].figures, seen[index].get(later));
        const indexes = Array.from({ length: end - first }, (_, offset) => first + offset);
        if (!indexes.every(stands)) continue;
        for (const index of indexes) picks[index] = { ...picks[index], key: later, figures: seen[index].get(later) };
    }
    return picks;
}

/**
 * The hours of a slice and how unsure they are. Noises are added, not squared: the same seeds move every point alike
 */
const hoursOf = ({ slice, figures }) => slice.fightXp / figures.speed;
const hoursNoise = (pick) => (hoursOf(pick) * pick.figures.speedNoise) / pick.figures.speed;

/** Hours, coins and noise over picks */
function totals(picks) {
    const hours = add(picks, hoursOf);
    const known = picks.length > 0 && picks.every(({ figures }) => figures.coins !== null);
    const coins = known ? add(picks, (pick) => hoursOf(pick) * pick.figures.coins) : null;
    return {
        hours,
        hoursNoise: add(picks, hoursNoise),
        coins,
        coinsPerHour: known && hours > 0 ? coins / hours : null,
        coinsNoise: known && hours > 0 ? add(picks, (pick) => hoursOf(pick) * pick.figures.coinsNoise) / hours : null,
        deathsPerHour: hours > 0 ? add(picks, (pick) => hoursOf(pick) * pick.figures.deaths) / hours : null,
    };
}

// --- Which rows to look at -----------------------------------------------------------------------------------------

/** Every zone but the dungeons, at every tier */
function everyPlace(gameData) {
    return Object.entries(gameData.actionDetailMap)
        .filter(([, action]) => action.type === COMBAT && action.combatZoneInfo && !action.combatZoneInfo.isDungeon)
        .flatMap(([zoneHrid, { maxDifficulty = 0 }]) =>
            Array.from({ length: maxDifficulty + 1 }, (_, difficultyTier) => ({ zoneHrid, difficultyTier }))
        );
}

/** A row that is not on offer for now: a few levels may change that */
const isBlocked = (row, rules) => row.status !== 'ok' || rules.tooDeadly(row.deaths.perHour);

/**
 * What a row is worth to the run before the market's limits; null when it is not on offer or its coins are not known
 */
function rawWorth(row, rules) {
    if (isBlocked(row, rules)) return null;
    return rules.coins ? row.coins.perHour : row.totalXp.perHour;
}

/**
 * The tier the climb of one zone asks for next; null when it is done. XP and coins rise with the tier up to where the
 * fighter starts to die, and fall from there, so the climb goes up for as long as a tier is not clearly behind the best
 * one, and down when the first ones asked are past the peak.
 * @param {Object[]} places - The zone's, by rising tier
 * @param {Array<Object|undefined>} seen - Their rows
 */
function nextTier(places, seen, rules, best) {
    const worths = seen.map((row) => (row ? rawWorth(row, rules) : null));
    const low = seen.findIndex(Boolean);
    if (low < 0)
        return Math.max(
            0,
            places.findLastIndex(({ difficultyTier }) => difficultyTier <= START_TIER)
        );
    const high = seen.findLastIndex(Boolean);
    const peak = Math.max(...worths.map((worth) => worth ?? -Infinity));
    const holds = (index) => worths[index] !== null && worths[index] >= peak - Math.abs(peak) * CLIMB_SLACK;
    if (high < places.length - 1 && holds(high)) {
        // Every tier up adds a smaller part than the one before it: a zone that stays far behind even so is left there
        const rise = high > low && !rules.coins ? worths[high] / worths[high - 1] : Infinity;
        if (!(worths[high] * Math.max(1, rise) ** (places.length - 1 - high) < best * (1 - NEAR))) return high + 1;
    }
    // Coins nothing prices are not priced a tier down either
    if (low > 0 && (holds(low) || seen.every((row) => !row || isBlocked(row, rules)))) return low - 1;
    return null;
}

/**
 * The rows of one point of the way: one seed for what could be the best there, a second for what is close to it.
 *
 * At the start nothing is known: every zone is asked, at the tiers {@link nextTier} climbs. At a later point only what
 * was near the best at the point before is asked again, with the tier above it, and what was not on offer there: a
 * zone that could not be cleared ten levels ago may be the best now. `thorough` asks everything everywhere.
 */
async function screen(run, state, before) {
    const { looks, rules, places, today, seeds, thorough } = run;
    const rows = new Map();
    const byKey = new Map(places.map((place) => [placeKey(place), place]));
    const ask = async (list) => {
        const missing = list.filter((place) => !rows.has(placeKey(place)));
        for (const row of await looks.look(state, missing, seeds.slice(0, 1))) rows.set(row.key, row);
    };
    const top = (list, read) => Math.max(...[...list.values()].map((row) => read(row) ?? -Infinity));
    const worth = (row) => (isBlocked(row, rules) ? null : rules.coins ? row.coins.limited : row.totalXp.perHour);
    const near = (list, share) => {
        const quick = quickEnough(list, rules);
        const best = top(list, (row) => (quick(row) ? worth(row) : null));
        return [...list.values()].filter(
            (row) => worth(row) != null && quick(row, SPEED_SLACK) && worth(row) >= best - Math.abs(best) * share
        );
    };

    if (thorough) await ask(places);
    else if (!before) {
        const zones = new Map(places.map(({ zoneHrid }) => [zoneHrid, []]));
        for (const place of places) zones.get(place.zoneHrid).push(place);
        for (const list of zones.values()) list.sort((a, b) => a.difficultyTier - b.difficultyTier);
        for (let next = [null]; next.length;) {
            const best = top(rows, (row) => rawWorth(row, rules));
            next = [...zones.values()].flatMap((list) => {
                const tier = nextTier(
                    list,
                    list.map((place) => rows.get(placeKey(place))),
                    rules,
                    best
                );
                return tier === null ? [] : [list[tier]];
            });
            await ask(next);
        }
    } else {
        const again = new Set(near(before, NEAR));
        const above = [...again].map((row) => ({ ...row, difficultyTier: row.difficultyTier + 1 }));
        const best = top(before, worth);
        const could = ({ totalXp, coins }) => (rules.coins ? coins.perHour : totalXp.perHour);
        for (const row of before.values()) {
            if (!isBlocked(row, rules)) continue;
            // Not cleared or not fought: nothing says how good it would be
            if (row.status !== 'ok' || could(row) >= best - Math.abs(best) * NEAR_DEADLY) again.add(row);
        }
        // How quick a zone has to be is set by the quickest, whatever it pays
        const quickest = top(before, (row) => (isBlocked(row, rules) ? null : row.totalXp.perHour));
        for (const row of before.values()) if (row.totalXp?.perHour === quickest) again.add(row);
        await ask([...again, ...above].map((row) => byKey.get(placeKey(row))).filter(Boolean));
    }
    if (today && !rows.has(today.key)) await ask([today]);

    if (rules.coins) await limitBest(run, rows);
    const close = new Set([
        ...near(rows, thorough ? CLOSE_THOROUGH : CLOSE).map((row) => row.key),
        ...(today ? [today.key] : []),
    ]);
    for (const row of await looks.look(state, [...close].map(placeOf), seeds)) {
        rows.set(row.key, row);
        if (rules.coins) await looks.limit(row);
    }
    return rows;
}

/**
 * Whether a row is as quick as the coins goal wants, next to the quickest of its point; `slack` lets a bit less pass
 */
function quickEnough(rows, rules) {
    if (!rules.coins) return () => true;
    const speeds = [...rows.values()].filter((row) => !isBlocked(row, rules)).map((row) => row.totalXp.perHour);
    const least = Math.max(0, ...speeds) * MIN_SPEED;
    return (row, slack = 0) => row.totalXp?.perHour >= least * (1 - slack);
}

/** What the market takes, asked best first down to where a row is no longer near the best: it only ever takes off */
async function limitBest({ looks, rules }, rows) {
    const quick = quickEnough(rows, rules);
    const open = [...rows.values()]
        .filter((row) => rawWorth(row, rules) !== null && quick(row, SPEED_SLACK))
        .sort((a, b) => b.coins.perHour - a.coins.perHour);
    let best = -Infinity;
    for (const row of open) {
        if (row.coins.perHour < best - Math.abs(best) * NEAR) return;
        await looks.limit(row);
        if (quick(row)) best = Math.max(best, row.coins.limited);
    }
}

// --- The way as the player reads it --------------------------------------------------------------------------------

/** One entry a stretch of picks in the same zone and charm */
function stagesOf(picks, run, confirmed) {
    const { goal, table, rules, firstLook } = run;
    const groups = [];
    for (const pick of picks) {
        const last = groups.at(-1);
        if (last && last[0].key === pick.key && last[0].slice.charm === pick.slice.charm) last.push(pick);
        else groups.push([pick]);
    }
    return groups.map((group) => {
        const { key, slice } = group[0];
        const [zoneHrid, tier] = key.split('|');
        const { to } = group.at(-1).slice;
        const sum = totals(group);
        const [from, until] = [levelsOf(slice.from, table), levelsOf(to, table)];
        const xp = Object.fromEntries(
            COMBAT_SKILLS.filter((name) => slice.charm.shares[name] > 0).map((name) => [
                `/skills/${name}`,
                add(group, (pick) => pick.slice.to[name] - pick.slice.from[name]),
            ])
        );
        const steps = [...new Set(group.map((pick) => pick.step))];
        const rows = steps.flatMap((step) => [run.tables[step]?.get(key), run.tables[step + 1]?.get(key)]);
        const named = (field) => [...new Set(rows.flatMap((row) => row?.coins?.[field] ?? []))];
        const rivals = rivalsOf(group, firstLook, rules);
        return {
            zoneHrid,
            difficultyTier: Number(tier),
            charm: slice.charm.piece,
            charmOwned: slice.charm.owned,
            fromLevel: goalLevel(goal, from),
            toLevel: goalLevel(goal, until),
            from: hridKeys(from),
            to: hridKeys(until),
            hours: sum.hours,
            hoursNoise: sum.hoursNoise,
            xp,
            xpPerHour: Object.fromEntries(Object.entries(xp).map(([hrid, amount]) => [hrid, amount / sum.hours])),
            deathsPerHour: sum.deathsPerHour,
            coins: {
                known: sum.coins !== null,
                total: sum.coins,
                perHour: sum.coinsPerHour,
                noise: sum.coinsNoise,
                unpriced: named('unpriced'),
                partial: named('partial'),
                estimated: named('estimated'),
                limitedBy: named('limitedBy'),
                unmeasured: named('unmeasured'),
                valuedAt: rows.find((row) => row?.coins)?.coins.valuedAt ?? null,
            },
            sure: rivals.some((rival) => rival.tied) ? 'tied' : 'clear',
            confirmed,
            rivals: rivals.slice(0, RIVALS),
        };
    });
}

const hridKeys = (levels) =>
    Object.fromEntries(Object.entries(levels).map(([name, level]) => [`/skills/${name}`, level]));

/** The other zones that were looked at over the same stretch, the closest first */
function rivalsOf(group, tables, rules) {
    const meanOf = (key) => {
        const each = group.map((pick) => figuresAt(tables, { ...pick, key }));
        if (each.some((figures) => !figures || rules.tooDeadly(figures.deaths) || rules.value(figures) === null)) {
            return null;
        }
        return Object.fromEntries(
            Object.keys(each[0]).map((field) => [field, add(each, (figures) => figures[field] ?? 0) / each.length])
        );
    };
    const keys = [...(tables[group[0].step]?.keys() ?? [])];
    const offered = rules.offered(keys.map((key) => [key, meanOf(key)]));
    const own = offered.find(([key]) => key === group[0].key)?.[1];
    if (!own) return [];
    return offered
        .filter(([, figures]) => figures !== own)
        .map(([key, figures]) => ({
            ...placeOf(key),
            behind: 1 - rules.value(figures) / rules.value(own),
            tied: !rules.beats(own, figures),
        }));
}

/** Why no zone is on offer over a step: each zone's row at the end of the step that takes it off the list */
function noZone({ firstLook, refuted, rules }, step) {
    const ends = [step + 1, step].map((point) => new Map([...(firstLook[point] ?? []), ...(refuted[point] ?? [])]));
    const keys = [...new Set(ends.flatMap((table) => [...table.keys()]))];
    const rows = keys.map((key) => {
        const both = ends.map((table) => table.get(key)).filter(Boolean);
        return both.find((row) => isBlocked(row, rules)) ?? both[0];
    });
    const unpriced = rows.filter((row) => !isBlocked(row, rules) && !row.coins.known);
    if (rules.coins && unpriced.length) {
        return { status: 'unpriced', unpriced: [...new Set(unpriced.flatMap((row) => row.coins.unpriced))] };
    }
    const cleared = rows.filter((row) => row.status === 'ok');
    if (cleared.length) {
        return { status: 'too_deadly', leastDeaths: Math.min(...cleared.map((row) => row.deaths.perHour)) };
    }
    const failed = rows.find((row) => row.status === 'failed');
    if (failed && !rows.some((row) => row.status === 'cannot_clear'))
        return { status: 'failed', reason: failed.reason };
    return { status: 'nothing_clears' };
}

/** What a run found out about the zones at its start and does not offer */
function leftOut(table, rules) {
    const place = ({ zoneHrid, difficultyTier }) => ({ zoneHrid, difficultyTier });
    const rows = [...(table?.values() ?? [])];
    return {
        tooDeadly: rows
            .filter((row) => row.status === 'ok' && rules.tooDeadly(row.deaths.perHour))
            .map((row) => ({ ...place(row), deathsPerHour: row.deaths.perHour })),
        cannotClear: rows.filter((row) => row.status === 'cannot_clear').map(place),
        failed: rows
            .filter((row) => row.status !== 'ok' && row.status !== 'cannot_clear')
            .map((row) => ({ ...place(row), why: row.status, reason: row.reason })),
        unpriced: rows
            .filter((row) => row.status === 'ok' && !row.coins.known)
            .map((row) => ({ ...place(row), items: row.coins.unpriced })),
    };
}

// --- The run -------------------------------------------------------------------------------------------------------

/** The request in the shape the rest works with, or an error that says what is wrong with it */
function readRequest(state, request, table) {
    const { goal = {}, objective = 'fastest', today = null, maxDeathsPerHour = null, charms = null } = request;
    const charmBudget = request.charmBudget ?? null;
    const level = goal.skillHrid ? goal.level : goal.combatLevel;
    const skill = goal.skillHrid ? goal.skillHrid.split('/').pop() : null;
    if (!Number.isInteger(level) || (skill !== null && !COMBAT_SKILLS.includes(skill))) {
        throw new RangeError(`[CombatRoute] Not a combat goal: ${JSON.stringify(goal)}`);
    }
    if (objective !== 'fastest' && objective !== 'coins') throw new RangeError(`[CombatRoute] ${objective}?`);
    if (maxDeathsPerHour !== null && !(maxDeathsPerHour >= 0)) {
        throw new RangeError(`[CombatRoute] ${maxDeathsPerHour} deaths an hour`);
    }
    if (charmBudget !== null && !(charmBudget >= 0)) {
        throw new RangeError(`[CombatRoute] ${charmBudget} coins for charms`);
    }
    const xp = Object.fromEntries(
        COMBAT_SKILLS.map((name) => {
            const { level: at = 1, experience = 0 } = state.skills[`/skills/${name}`] ?? {};
            // The level is what counts: a state may carry a level its experience is short of
            return [name, Math.max(experience, table[at] ?? 0)];
        })
    );
    return { goal: { skill, level }, objective, today, maxDeathsPerHour, charms, charmBudget, xp };
}

/** Each charm's share of a fight's XP, by skill, from one fight of a fighter that may wear them all */
async function readShares(run, state, charms) {
    const { looks, table, places, seeds } = run;
    const top = table.length - 1;
    const able = stateAt(state, Object.fromEntries(COMBAT_SKILLS.map((name) => [name, table[top]])), table);
    const zones = [...new Set(places.map(({ zoneHrid }) => zoneHrid))].slice(0, SHARE_TRIES);
    let rows = [];
    for (const zoneHrid of zones) {
        const place = { zoneHrid, difficultyTier: 0 };
        const asked = charms.map(({ piece, worn }) => (worn ? place : { ...place, charm: piece }));
        rows = await looks.look(able, asked, seeds.slice(0, 1));
        if (rows[0].status === 'ok') break;
    }
    if (rows[0]?.status !== 'ok') {
        throw new RouteEnd(rows[0]?.status === 'failed' ? 'failed' : 'nothing_clears', { reason: rows[0]?.reason });
    }
    const whole = rows[0].totalXp.perHour;
    return charms.flatMap((charm, index) => {
        if (rows[index].status !== 'ok') return [];
        const each = Object.entries(rows[index].xp).map(([hrid, { perHour }]) => [
            hrid.split('/').pop(),
            perHour / whole,
        ]);
        return [{ ...charm, shares: Object.fromEntries(each) }];
    });
}

/** The slices of a way in steps, each with where on its step it lies, and the state at every point */
function layOut(run, state, path) {
    const { goal, table } = run;
    const progress = (xp) =>
        goal.skill
            ? fractionalLevelOf(xp[goal.skill], table)
            : add(COMBAT_SKILLS, (name) => fractionalLevelOf(xp[name], table));
    let charm = null;
    const steps = gridOf(path.slices, table).map((raw) => {
        const slices = goal.skill ? raw : byCharm(raw, charm, table);
        charm = slices.at(-1).charm;
        const [start, end] = [progress(slices[0].from), progress(slices.at(-1).to)];
        const at = slices.map(({ from, to }) =>
            end > start ? ((progress(from) + progress(to)) / 2 - start) / (end - start) : 0.5
        );
        return { slices, at };
    });
    const points = [steps[0].slices[0].from, ...steps.map(({ slices }) => slices.at(-1).to)];
    return { steps, points: points.map((xp) => stateAt(state, xp, table)) };
}

/** Fight the picked zones and today's again with fresh seeds, and pick again from those alone */
async function confirm(run, picks, banned) {
    const { looks, steps, points, rules, today, request, confirmSeeds } = run;
    const reach = picks.at(-1).step + 1;
    const wanted = steps.slice(0, reach).map((_step, step) => {
        const here = picks.filter((pick) => pick.step === step).map((pick) => pick.key);
        const from = picks.findLast((pick) => pick.step < step)?.key;
        const places = new Set([...here, from, today?.key].filter(Boolean));
        return new Set([...places].filter((key) => !banned[step].has(key)));
    });
    const tables = [];
    for (let point = 0; point <= reach; point++) {
        run.at = { phase: 'confirm', point, points: reach + 1 };
        const keys = [...new Set([...(wanted[point - 1] ?? []), ...(wanted[point] ?? [])])];
        const rows = await looks.look(points[point], keys.map(placeOf), confirmSeeds);
        if (request.objective === 'coins') for (const row of rows) await looks.limit(row);
        tables.push(setNoise(new Map(rows.map((row) => [row.key, row]))));
    }
    const allowed = (step, key) => wanted[step].has(key);
    return { tables, wanted, picks: pickZones(steps.slice(0, reach), tables, rules, today?.key, allowed) };
}

/**
 * The zones of the way: picked from the first look, checked with fresh seeds, and picked again where those take a zone
 * off the list. Leaves `run.picks` and `run.tables` as they were checked.
 * @returns {Promise<Object|null>} What `settle` made of them; null when nothing is on offer
 */
async function choose(run, settle) {
    const { firstLook, rules, steps, today } = run;
    const banned = steps.map(() => new Set());
    run.refuted = firstLook.map(() => new Map());
    for (;;) {
        const picks = pickZones(steps, firstLook, rules, today?.key, (step, key) => !banned[step].has(key));
        run.picks = picks;
        if (!picks.length) return null;
        const checked = await confirm(run, picks, banned);
        const end = checked.picks.length;
        // Not cleared, or too many deaths, with the fresh seeds: not picked there again
        if (end < picks.length) {
            const { step } = picks[end];
            for (const key of checked.wanted[step]) {
                banned[step].add(key);
                for (const point of [step, step + 1]) run.refuted[point].set(key, checked.tables[point].get(key));
            }
            continue;
        }
        run.tables = checked.tables;
        run.picks = await withCoins(run, checked.picks);
        return run.picks.length ? settle(run.picks, true) : null;
    }
}

/** The picks with what the market takes of their drops counted */
async function withCoins(run, picks) {
    const { looks, tables } = run;
    for (const { key, step } of picks) {
        await looks.limit(tables[step].get(key));
        await looks.limit(tables[step + 1].get(key));
    }
    tables.forEach(setNoise);
    return picks.map((pick) => ({ ...pick, figures: figuresAt(tables, pick) }));
}

/**
 * Today's zone in today's charm, on the way that charm leads, with the seeds the route was confirmed with. Followed to
 * the goal, or for {@link STAY_FACTOR} times as long as the route takes.
 */
async function stay(run, state, worn, routeHours) {
    const { looks, table, today, request, rules, confirmSeeds } = run;
    const place = { zoneHrid: today.zoneHrid, difficultyTier: today.difficultyTier, charm: worn.piece };
    const none = {
        ...place,
        hours: null,
        hoursNoise: null,
        atLeast: false,
        coins: null,
        deathsPerHour: null,
        tooDeadly: false,
    };
    const path = routePath({ xp: request.xp, goal: request.goal, charms: [worn], table, budget: 0 });
    if (!path) return { ...none, status: 'never' };
    const { steps, points } = layOut(run, state, path);
    const picks = [];
    let before = null;
    let atLeast = false;
    for (const [point, at] of points.entries()) {
        run.at = { phase: 'stay', point, points: points.length };
        const [row] = await looks.look(at, [placeOf(today.key)], confirmSeeds);
        if (row.status !== 'ok') return { ...none, status: row.status, reason: row.reason };
        await looks.limit(row);
        setNoise(new Map([[row.key, row]]));
        if (before) {
            const { slices, at: along } = steps[point - 1];
            slices.forEach((slice, index) =>
                picks.push({ key: row.key, step: point - 1, slice, figures: onSlice(before, row, along[index]) })
            );
        }
        before = row;
        atLeast = !rules.coins && point < points.length - 1 && totals(picks).hours >= routeHours * STAY_FACTOR;
        if (atLeast) break;
    }
    const { hours, hoursNoise: noise, coins, coinsPerHour, coinsNoise, deathsPerHour } = totals(picks);
    return {
        ...place,
        status: 'ok',
        hours,
        hoursNoise: noise,
        /** Longer than `hours`: it was not followed to the goal */
        atLeast,
        coins: { known: coins !== null, total: atLeast ? null : coins, perHour: coinsPerHour, noise: coinsNoise },
        deathsPerHour,
        tooDeadly: picks.some(({ figures }) => rules.tooDeadly(figures.deaths)),
    };
}

/** Whether the route is worth leaving today's zone or charm for */
function judge({ request, today }, picks, sum, here) {
    if (!today) return 'no_baseline';
    if (here.status === 'never') return 'only_route';
    if (here.status !== 'ok') return 'stay_unknown';
    if (picks.every(({ key, slice }) => key === today.key && slice.charm.worn)) return 'same';
    if (here.tooDeadly) return 'only_route';
    const coins = request.objective === 'coins';
    if (coins && !here.coins.known) return 'stay_unknown';
    const [ahead, noise] = coins
        ? [sum.coinsPerHour - here.coins.perHour, sum.coinsNoise + here.coins.noise]
        : [here.hours - sum.hours, here.hoursNoise + sum.hoursNoise];
    if (ahead > noise) return 'better';
    return ahead < -noise ? 'worse' : 'tie';
}

const isLive = (characterId) => {
    const live = dataManager.getCurrentCharacterId();
    return !dataManager.getIsCharacterSwitching?.() && live != null && String(live) === String(characterId);
};

/** One charm of the route: what it costs, from where to where it is on, and what a bought one saves */
function charmLine(charm, picks, { goal, table, charms }) {
    const mine = picks.filter((pick) => pick.slice.charm === charm);
    const levels = ({ slice }) => goalLevel(goal, levelsOf(slice.from, table));
    let savesHours = null;
    if (charm.cost > 0 && goal.skill) {
        savesHours = add(mine, (pick) => {
            const wearable = charms.filter((each) => each.cost === 0 && meets(each, levelsOf(pick.slice.from, table)));
            const held = Math.max(...wearable.map((each) => each.shares[goal.skill] || 0));
            return held > 0 ? hoursOf(pick) * (charm.shares[goal.skill] / held - 1) : Infinity;
        });
    }
    const { piece, owned, worn, cost } = charm;
    return { piece, owned, worn, cost, fromLevel: levels(mine[0]), savesHours };
}

/**
 * Charms on sale the route does without because the coins, the player's budget or the levels are not there. `after`:
 * the money holds it alone, but not beside what was bought first.
 */
function outOfReach(charms, { slices, short }, coins, spend, table) {
    const levels = levelsOf(slices.at(-1).to, table);
    const used = new Set(slices.map(({ charm }) => charm.piece?.itemHrid));
    const cheapest = new Map();
    for (const charm of charms) {
        if (!(charm.cost > 0) || used.has(charm.piece.itemHrid)) continue;
        const known = cheapest.get(charm.piece.itemHrid);
        if (!known || charm.cost < known.cost) cheapest.set(charm.piece.itemHrid, charm);
    }
    return [...cheapest.values()].flatMap((charm) => {
        const why = !meets(charm, levels)
            ? 'level'
            : charm.cost > coins
              ? 'coins'
              : charm.cost > spend
                ? 'budget'
                : null;
        if (why) return [{ ...charm.piece, why, cost: charm.cost }];
        const missed = short.find((each) => each.piece.itemHrid === charm.piece.itemHrid);
        if (!missed) return [];
        return [{ ...missed.piece, why: spend < coins ? 'budget' : 'coins', after: true, cost: missed.cost }];
    });
}

/** The buffs counted in every fight that end before the route does */
const endingWithin = (state, hours) =>
    expiringWithin({ ...state, schedule: null }, hours).filter(
        ({ actionTypes }) => !actionTypes || actionTypes.includes(COMBAT)
    );

/** Everything about the fighter but its levels, as text */
const gearKey = (state) => contentKey({ ...state, skills: {} });

/** What a route rests on, to tell later whether it still holds */
const routeBasis = (state) => ({
    takenAt: state.takenAt,
    characterId: state.characterId,
    fighter: state.combat.from,
    gear: gearKey(state),
});

/**
 * Whether the character is past the goal, or past the first stage, of a route
 */
function passedOf({ goal, stages }, state) {
    const first = stages?.[0];
    if (!first) return null;
    const level = (name) => state.skills[`/skills/${name}`]?.level || 1;
    const now = goal.skillHrid
        ? state.skills[goal.skillHrid]?.level || 1
        : combatLevel(Object.fromEntries(COMBAT_SKILLS.map((name) => [name, level(name)]))).level;
    if (now >= (goal.level ?? goal.combatLevel)) return 'goal';
    if (first.toLevel > first.fromLevel) return now >= first.toLevel ? 'first' : null;
    // A stretch of a combat-level way that starts and ends on one level: what it raises says whether it is done
    const raised = Object.keys(first.to).filter((hrid) => first.to[hrid] > first.from[hrid]);
    return raised.length && raised.every((hrid) => state.skills[hrid]?.level >= first.to[hrid]) ? 'first' : null;
}

/**
 * Whether a route still speaks of this character.
 * @param {Object} route - From {@link combatRoute}
 * @param {AccountState} state - The character now
 * @param {number} [now] - Epoch ms
 * @returns {{ageMs: number, stale: boolean, otherGear: boolean, otherCharacter: boolean,
 *   passed: 'goal'|'first'|null}} `passed`: the levels are at the goal, or past the first stage. `stale`: a week old or more.
 *   `otherGear`: gear, food, abilities, rooms or buffs are not those it was worked out with; levels are expected to
 *   move
 */
export function routeAge(route, state, now = Date.now()) {
    const { basis } = route;
    const ageMs = Math.max(0, now - basis.takenAt);
    return {
        ageMs,
        stale: ageMs >= STALE_AFTER_MS,
        otherGear: basis.gear !== gearKey(state),
        otherCharacter: String(basis.characterId) !== String(state.characterId),
        passed: passedOf(route, state),
    };
}

const PLAN = { better: 'route', only_route: 'route', same: 'stay', tie: 'stay', worse: 'stay' };

/**
 * The way from an account state to a combat goal: which zone, tier and charm from which level to which.
 *
 * Reads nothing of the live character but prices and settings, and writes nothing. {@link MIN_HOURS} simulated hours a
 * seed or more, whatever is asked.
 *
 * @param {AccountState} state - Not changed. Needs its `combat` block
 * @param {Object} request
 * @param {{skillHrid: string, level: number}|{combatLevel: number}} request.goal
 * @param {'fastest'|'coins'} [request.objective] - `coins`: the zones that pay best among those at least
 *   {@link MIN_SPEED} as quick as the quickest; it buys no charm
 * @param {{zoneHrid: string, difficultyTier?: number}|null} [request.today] - Where the player fights now. Without it
 *   the route is never called better
 * @param {number|null} [request.maxDeathsPerHour] - The most the player accepts. Null: any
 * @param {Array<{zoneHrid: string, difficultyTier?: number}>} [request.places] - The zones and tiers to choose from;
 *   every one but the dungeons when left out
 * @param {Piece[]} [request.charms] - The charms to choose from beside the one worn and none; when left out those owned
 *   and those on sale
 * @param {number|null} [request.charmBudget] - The most to spend on charms in all. Left out or null: any, up to the
 *   state's coins. A charm that costs more than it is named in `notOffered` with `why: 'budget'`
 * @param {Object} [options]
 * @param {number} [options.hours] - Simulated hours a seed
 * @param {number[]} [options.seeds] - Two or more, to choose by
 * @param {number[]} [options.confirmSeeds] - Two or more others, to check the choice and quote the hours by
 * @param {boolean} [options.thorough] - Look at every zone and tier at every point
 * @param {Object} [options.gameData]
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.onProgress] - `{phase, point, points, fights}`; `phase` is 'charms', 'zones', 'confirm' or
 *   'stay'
 * @param {Map} [options.kept] - Fights from an earlier run, added to by this one; good for one login's game data
 * @param {Object} [overrides] - `{stageFights, stageRates, capProfitRate, runSimulation, concurrency}`
 * @returns {Promise<Object>} See {@link RouteStatus} for `status`
 * @throws {RangeError} For a request that makes no sense
 * @throws {Error} With `problem: 'fighter'` for a state without a combat kit, `'game_data'` before the game has loaded
 */
export async function combatRoute(state, request, options = {}, overrides = {}) {
    const { hours = MIN_HOURS, seeds = [1, 2], confirmSeeds = [3, 4], thorough = false, signal = null } = options;
    const { gameData = buildGameDataPayload(), onProgress, kept = new Map() } = options;
    const deps = { stageFights, stageRates, capProfitRate, runSimulation, ...overrides };
    const table = gameData?.levelExperienceTable;
    if (!table) throw refused('No game data yet', 'game_data');
    if (!state?.combat || !state.kits?.[COMBAT]) throw refused('The state has no combat kit', 'fighter');
    if (seeds.length < 2 || confirmSeeds.length < 2 || seeds.some((seed) => confirmSeeds.includes(seed))) {
        throw new RangeError('[CombatRoute] Two seeds or more to choose by, and as many others to check by');
    }
    const asked = readRequest(state, request, table);
    const { goal, objective } = asked;
    const now = levelsOf(asked.xp, table);
    const today = asked.today && {
        zoneHrid: asked.today.zoneHrid,
        difficultyTier: asked.today.difficultyTier ?? 0,
    };
    if (today) today.key = placeKey(today);

    const result = {
        status: 'done',
        reason: null,
        goal: request.goal,
        objective,
        maxDeathsPerHour: asked.maxDeathsPerHour,
        fromLevel: goalLevel(goal, now),
        /** The level the stages lead to: the goal's, or less for a run that ended early */
        reached: goalLevel(goal, now),
        stages: [],
        hours: 0,
        hoursNoise: 0,
        coins: null,
        charms: [],
        charmCost: 0,
        notOffered: { charms: [], zones: null },
        sameZone: null,
        stay: null,
        verdict: null,
        plan: null,
        endingBuffs: [],
        warnings: [],
        basis: routeBasis(state),
        looked: { fights: 0, places: 0, points: [] },
    };
    if (result.fromLevel >= goal.level) return { ...result, status: 'reached', hours: 0 };
    const cap = table.length - 1;
    const most = goalLevel(goal, Object.fromEntries(COMBAT_SKILLS.map((name) => [name, cap])));
    if (goal.level > most) return { ...result, status: 'above_cap', cap: most };

    const run = {
        goal,
        table,
        objective,
        request: asked,
        today,
        seeds,
        confirmSeeds,
        thorough,
        rules: rulesOf(asked),
        places: [
            // Each once
            ...new Map(
                (request.places ?? everyPlace(gameData)).map(({ zoneHrid, difficultyTier = 0 }) => {
                    const place = { zoneHrid, difficultyTier };
                    return [placeKey(place), place];
                })
            ).values(),
        ],
        steps: [],
        points: [],
        tables: [],
        firstLook: [],
        at: { phase: 'charms', point: 0, points: 0 },
    };
    run.looks = createLooks({
        gameData,
        hours,
        signal,
        kept,
        deps,
        isCurrent: () => isLive(state.characterId),
        onFight: (fights) => onProgress?.({ ...run.at, fights }),
    });

    /** The stages of picks, and what they add up to, put on the result */
    const settle = (picks, confirmed) => {
        const sum = totals(picks);
        const stages = stagesOf(picks, run, confirmed);
        const bought = [...new Set(picks.map((pick) => pick.slice.charm))];
        Object.assign(result, {
            stages,
            hours: sum.hours,
            hoursNoise: sum.hoursNoise,
            reached: stages.at(-1)?.toLevel ?? result.fromLevel,
            deathsPerHour: sum.deathsPerHour,
            coins: { known: sum.coins !== null, total: sum.coins, perHour: sum.coinsPerHour, noise: sum.coinsNoise },
            charms: bought.map((charm) => charmLine(charm, picks, run)),
            charmCost: add(bought, (charm) => charm.cost),
            endingBuffs: endingWithin(state, sum.hours),
        });
        return sum;
    };

    let phase = 'charms';
    let picks = [];
    try {
        const { charms, refused: left } = offeredCharms(state, { ...asked, mayBuy: objective !== 'coins' }, gameData);
        result.notOffered.charms = left;
        run.charms = await readShares(run, state, charms);
        const funds = state.coins ?? 0;
        const spend = Math.min(funds, asked.charmBudget ?? funds);
        const path = routePath({ xp: asked.xp, goal, charms: run.charms, table, budget: spend });
        if (!path) return { ...result, status: 'not_trained' };
        result.notOffered.charms = [...left, ...outOfReach(run.charms, path, funds, spend, table)];
        Object.assign(run, layOut(run, state, path));

        phase = 'zones';
        for (const [point, at] of run.points.entries()) {
            run.at = { phase, point, points: run.points.length };
            const rows = await screen(run, at, run.tables[point - 1]);
            run.tables[point] = setNoise(rows);
            result.looked.points.push(
                goalLevel(goal, levelsOf(run.steps[point]?.slices[0].from ?? run.steps.at(-1).slices.at(-1).to, table))
            );
            if (point === 0) result.notOffered.zones = leftOut(rows, run.rules);
            if (!run.rules.offered([...rows].map(([key, row]) => [key, onSlice(row, row, 0)])).length) break;
        }
        run.firstLook = run.tables;

        phase = 'confirm';
        const sum = await choose(run, settle);
        const flat = run.steps.flatMap(({ slices, at }, step) =>
            slices.map((slice, index) => ({ step, slice, at: at[index] }))
        );
        picks = run.picks;
        if (picks.length < flat.length) {
            return { ...result, ...noZone(run, flat[picks.length].step) };
        }
        if (today) {
            const same = flat.map((pick) => ({ ...pick, figures: figuresAt(run.tables, { ...pick, key: today.key }) }));
            if (same.every(({ figures }) => figures)) {
                const { hours: long, hoursNoise: noise } = totals(same);
                result.sameZone = { hours: long, hoursNoise: noise };
            }
        }

        phase = 'stay';
        if (today) {
            const worn = run.charms.find((charm) => charm.worn);
            result.stay = await stay(run, state, worn, sum.hours);
        }
        result.verdict = judge(run, picks, sum, result.stay);
        result.plan = PLAN[result.verdict] ?? null;
        return result;
    } catch (error) {
        const status =
            error instanceof RouteEnd ? error.status : error?.problem === 'character' ? 'character_changed' : null;
        if (!status) throw error;
        // Nothing of the character that left is shown to the one that came
        if (status === 'character_changed') return { status, stages: [], verdict: null, plan: null };
        if (status === 'stopped' && phase !== 'stay' && run.firstLook.length + run.tables.length > 0) {
            // The choice so far, not checked and not compared with staying
            run.firstLook = run.firstLook.length ? run.firstLook : run.tables;
            run.tables = run.firstLook;
            settle(pickZones(run.steps, run.tables, run.rules, today?.key), false);
        }
        return { ...result, ...error.detail, status, stoppedIn: status === 'stopped' ? phase : undefined };
    } finally {
        result.warnings.push(...run.looks.warnings);
        result.looked.fights = run.looks.fought();
        result.looked.places = run.firstLook[0]?.size ?? run.tables[0]?.size ?? 0;
    }
}
