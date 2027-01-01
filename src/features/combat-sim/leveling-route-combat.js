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
 *    noisy rows looks better than it is. The hours quoted are the fresh ones'. A picked zone those refuse is out for
 *    good: the points are looked at again without it and the next best is checked in its turn ({@link choose}).
 * 6. Today's zone and charm on their own way to the goal, with the same seeds. The route is better only when it is
 *    ahead of that by more than the noise.
 *
 * A stage goes to a zone it was only as good as, when that one is ahead by the fresh seeds and by two more
 * ({@link settleRivals}). Before every zone is called too deadly, those nearest to the player's deaths are judged by
 * more seeds ({@link relook}).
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
 * @typedef {'better'|'tie'|'worse'|'same'|'only_route'|'stay_unknown'|'not_comparable'|'no_baseline'} Verdict
 *   Against staying in today's zone and charm. `same`: the route is to stay. `only_route`: staying never gets there, or
 *   is over the player's deaths. `stay_unknown`: today's zone has no figures to compare with. `not_comparable`
 *   (`coins` only): what is not known of either side's coins could turn the answer; `unsure` says what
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
import { cannotBuy } from '../../utils/ironcow-valuation.js';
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
/** Up to this many times the player's deaths, a zone may be under them by more seeds; one further over is not asked */
const NEAR_LIMIT = 2;
/** Zones that near asked with more seeds, at one point or step, before the way is given up as too deadly */
const RELOOKS = 3;
/** Rows asked at a time where a step has no zone on offer yet */
const WIDER = 8;
/**
 * Two hourly amounts of one item within this share of each other are one: the seeds make that much. Not for drops with
 * no measured market, whose difference may be all there is of a lead
 */
const SAME_AMOUNT = 0.05;
/** Levels an ability gains from the fighting itself; more is a book, and another fighter */
const ABILITY_DRIFT = 5;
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
    // Without a market an Iron Cow, or Iron Cow Mode, has the shop alone
    const noMarket = cannotBuy() || String(state.gameMode || '').includes('ironcow');
    if (noMarket || detail.isTradable !== true) return null;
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
    const { kits, combat } = state;
    // Where the gear was read from fights nothing, and nor do the kit's drinks: a fight takes `combat.drinks`
    const fighter = {
        ...state,
        takenAt: 0,
        kits: { ...kits, [COMBAT]: { ...kits[COMBAT], drinks: [] } },
        combat: { ...combat, from: null },
    };
    return `${stageKey(fighter)}\n${JSON.stringify(buffs)}`;
}

/** The fights of a run, each fought once, and the rows they make at the prices the run began with */
function createLooks({ gameData, hours, signal, kept, deps, isCurrent, onFight }) {
    const priceCache = new Map();
    const lost = new Map();
    const unmeasured = new Set();
    const warnings = new Set();
    let fought = 0;
    /** The fights this run made, and those of an earlier one it used, by the state they are of */
    const mine = new Map();
    const reused = new Map();
    const put = (map, known, id) => map.set(known, (map.get(known) ?? new Set()).add(id));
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

    const idOf = (choice, seed) =>
        `${placeKey(choice)}|${choice.charm === undefined ? '' : JSON.stringify(choice.charm)}|${seed}|${hours}`;

    /** Fight what is not known yet, and give the rows; `charms` gives a row a charm in place of a zone */
    async function look(state, choices, seeds) {
        check();
        const known = of(kept, state);
        const failed = of(lost, state);
        for (const seed of seeds) {
            for (const each of choices) {
                if (!known.has(idOf(each, seed)) || mine.get(known)?.has(idOf(each, seed))) continue;
                put(reused, known, `${placeKey(each)}|${seed}`);
            }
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
                if (status === 'stopped') continue;
                map.set(idOf(missing[index], seed), { status, reason, run: runs[0] });
                put(mine, known, idOf(missing[index], seed));
            }
            check();
            // Stopped from elsewhere
            if (stage.status === 'stopped') throw new RouteEnd('stopped');
        }
        return rowsOf(state, choices, seeds);
    }

    /** The rows of fights already fought; a seed not fought is left out of its row */
    function rowsOf(state, choices, seeds) {
        const [known, failed] = [of(kept, state), of(lost, state)];
        const fights = choices.map((choice) => {
            const each = seeds
                .map((seed) => known.get(idOf(choice, seed)) ?? failed.get(idOf(choice, seed)))
                .filter(Boolean);
            const bad = each.find(({ status }) => status !== 'ok' && status !== 'cannot_clear');
            const stuck = each.find(({ status }) => status === 'cannot_clear');
            const { status, reason } = bad ?? stuck ?? each[0];
            return { ...choice, status, reason, runs: bad ? [] : each.map(({ run }) => run) };
        });
        const rows = deps.stageRates({ characterId: state.characterId, fights }, { gameData, priceCache });
        return rows.map((row) => ({ ...row, key: placeKey(row), seeds: seeds.length }));
    }

    /** After a stop: the rows that can be told by now, all their seeds fought or one of them not cleared */
    function told(state, choices, seeds) {
        const known = of(kept, state);
        const each = choices.filter((choice) => {
            const runs = seeds.map((seed) => known.get(idOf(choice, seed)));
            return runs.every(Boolean) || runs.some((run) => run?.status === 'cannot_clear');
        });
        return each.length ? rowsOf(state, each, seeds) : [];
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

    return {
        look,
        told,
        limit,
        warnings,
        fought: () => fought,
        reused: () => add([...reused.values()], ({ size }) => size),
    };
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
 * @param {Function} [allowed] - Whether a zone may be picked over a step, at that part of it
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
                allowed(step, each, at[index]) ? onSlice(row, tables[step + 1].get(each), at[index]) : null,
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

/** Whether a row of the second check takes its zone off the list there */
const isRefused = (row, rules) => isBlocked(row, rules) || (rules.coins && !row.coins.known);

/**
 * The rows of a point as they stand: the first look's, but the second check's for a zone it refused somewhere
 * (`run.recast`). All that is picked, named beside a stage, or given as a reason after the first look is read from here.
 * The others keep their first look, so that a zone taken up later is held against today's by the same seeds as any was.
 */
function standingAt(run, point) {
    const rows = run.firstLook[point];
    const checked = [...(run.fresh[point] ?? [])].filter(([key]) => run.recast.has(key));
    return checked.length ? new Map([...(rows ?? []), ...checked]) : rows;
}
const standing = (run) => run.firstLook.map((_rows, point) => standingAt(run, point));

/** Whether a zone was taken off a step, at one part of it or (with no `at`) at any */
const isDropped = (run, step, key, at = null) =>
    at === null
        ? [...run.dropped].some((each) => each.startsWith(`${step}|`) && each.endsWith(`|${key}`))
        : run.dropped.has(`${step}|${at}|${key}`);

/** Whether a zone is judged by the average of every seed at a state: {@link relook} */
const isAveraged = (run, state, key) => run.averaged.has(`${key}|${contentKey(state)}`);

/** The seeds the second check goes by for a zone at a state */
const checkSeeds = (run, state, key) =>
    isAveraged(run, state, key) ? [...run.seeds, ...run.confirmSeeds] : run.confirmSeeds;

/** Fight zones with the seeds of the second check at a point; `read` gives the rows in another way than by fighting */
async function checkRows(run, point, keys, read = run.looks.look) {
    const rows = [];
    const state = run.points[point];
    for (const averaged of [false, true]) {
        const group = [...keys].filter((key) => isAveraged(run, state, key) === averaged);
        if (group.length) rows.push(...(await read(state, group.map(placeOf), checkSeeds(run, state, group[0]))));
    }
    return rows;
}

/** Take in rows of the second check */
function recheck(run, point, rows) {
    run.fresh[point] ??= new Map();
    for (const row of rows) {
        run.fresh[point].set(row.key, row);
        if (isRefused(row, run.rules)) run.recast.add(row.key);
    }
    setNoise(run.fresh[point]);
}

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
    if (low > 0 && (holds(low) || isBlocked(seen[low], rules))) return low - 1;
    return null;
}

/**
 * The rows of one point of the way: one seed for what could be the best there, a second for what is close to it.
 *
 * At the start nothing is known: every zone is asked, at the tiers {@link nextTier} climbs. At a later point only what
 * was near the best at the point before is asked again, with the tier above it, and what was not on offer there: a
 * zone that could not be cleared ten levels ago may be the best now. `thorough` asks everything everywhere.
 *
 * Asked again after a zone was refused, it adds to the rows there are: what is near the best is another matter without
 * that zone.
 */
async function screen(run, point) {
    const { looks, rules, places, today, seeds, thorough } = run;
    const state = run.points[point];
    const rows = run.firstLook[point] ?? new Map();
    const byKey = new Map(places.map((place) => [placeKey(place), place]));
    const ask = async (list) => {
        const missing = list.filter((place) => !rows.has(placeKey(place)));
        for (const row of await looks.look(state, missing, seeds.slice(0, 1))) rows.set(row.key, row);
    };
    // Refused at an end of a step this point is on, or taken off that step, a zone sets no bar for the others here
    const gone = new Set(
        [point - 1, point, point + 1].flatMap((at) =>
            [...(run.fresh[at]?.values() ?? [])].filter((row) => isRefused(row, rules)).map((row) => row.key)
        )
    );
    const off = (key) => gone.has(key) || isDropped(run, point - 1, key) || isDropped(run, point, key);
    const left = (list) => new Map([...list].filter(([key]) => !off(key)));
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
    else if (point === 0) {
        const zones = new Map(places.map(({ zoneHrid }) => [zoneHrid, []]));
        for (const place of places) zones.get(place.zoneHrid).push(place);
        for (const list of zones.values()) list.sort((a, b) => a.difficultyTier - b.difficultyTier);
        const seen = (place) => {
            const key = placeKey(place);
            return (run.recast.has(key) && run.fresh[point]?.get(key)) || rows.get(key);
        };
        for (let next = [null]; next.length;) {
            const best = top(left(rows), (row) => rawWorth(row, rules));
            next = [...zones.values()].flatMap((list) => {
                const tier = nextTier(list, list.map(seen), rules, best);
                return tier === null ? [] : [list[tier]];
            });
            await ask(next);
        }
    } else {
        const before = left(standingAt(run, point - 1));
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

    // Once more where a second seed takes one of the best off the list (or finds it too slow for the coins goal): the
    // ones behind it are the best then
    for (let lost = true; lost;) {
        const open = left(rows);
        if (rules.coins) await limitBest(run, open);
        const close = new Set([
            ...near(open, thorough ? CLOSE_THOROUGH : CLOSE).map((row) => row.key),
            ...(today ? [today.key] : []),
        ]);
        const once = [...close].filter((key) => rows.get(key).seeds < seeds.length);
        lost = false;
        for (const row of await looks.look(state, once.map(placeOf), seeds)) {
            const was = !isBlocked(rows.get(row.key), rules);
            rows.set(row.key, row);
            lost ||= was && (isBlocked(row, rules) || !quickEnough(left(rows), rules)(row));
            if (rules.coins) await looks.limit(row);
        }
    }
    return setNoise(rows);
}

/**
 * Look for a zone where the step up to a point has none on offer: what was on offer at one end and was not asked at the
 * other, the best first, then the tiers below those asked. A way is not given up while a zone nobody asked could do.
 */
async function widen(run, point) {
    const { looks, rules, places, seeds, points, steps, firstLook } = run;
    const ends = [point - 1, point];
    const ats = [...steps[point - 1].at, 1];
    const lacks = () => {
        const [before, after] = ends.map((at) => standingAt(run, at));
        const offers = (at) =>
            rules.offered(
                [...before]
                    .filter(([key]) => !isDropped(run, point - 1, key, at))
                    .map(([key, row]) => [key, onSlice(row, after.get(key), at)])
            );
        return ats.some((at) => !offers(at).length);
    };
    // Coins are held to the market near the best alone, and the best may be out at the other end
    if (rules.coins && lacks()) {
        for (const at of ends) {
            // One over the deaths limit here may be under it half way
            for (const row of firstLook[at].values()) await looks.limit(row);
            setNoise(firstLook[at]);
        }
    }
    while (lacks()) {
        const [before, after] = ends.map((at) => standingAt(run, at));
        const half = [...before, ...after].filter(
            ([key, row]) => !(before.has(key) && after.has(key)) && !isRefused(row, rules)
        );
        let next = half
            .sort(([, a], [, b]) => rawWorth(b, rules) - rawWorth(a, rules))
            .slice(0, WIDER)
            .map(([key]) => placeOf(key));
        if (!next.length) {
            const lowest = new Map();
            for (const { zoneHrid, difficultyTier } of [...before.values(), ...after.values()]) {
                lowest.set(zoneHrid, Math.min(difficultyTier, lowest.get(zoneHrid) ?? Infinity));
            }
            next = places.filter((place) => place.difficultyTier < (lowest.get(place.zoneHrid) ?? Infinity));
        }
        if (!next.length) {
            await relook(run, ends);
            return;
        }
        for (const at of ends) {
            const missing = next.filter((place) => !firstLook[at].has(placeKey(place)));
            for (const row of await looks.look(points[at], missing, seeds.slice(0, 1))) firstLook[at].set(row.key, row);
            if (rules.coins) for (const place of next) await looks.limit(firstLook[at].get(placeKey(place)));
            setNoise(firstLook[at]);
        }
    }
}

/**
 * Before the points of `ends` are given up as too deadly: one seed can put a zone over the player's deaths that is not.
 * Those nearest to them are fought with every seed there is, and count by the average of all at these points from then
 * on, in the second check too. At any other point a zone still has to stand by the second check's own seeds. Not one the
 * second check refused: its seeds had not chosen it.
 */
async function relook(run, ends) {
    const { looks, rules, seeds, confirmSeeds, points, firstLook } = run;
    const all = [...seeds, ...confirmSeeds];
    const done = (key) => ends.every((at) => firstLook[at].get(key)?.seeds === all.length);
    const most = new Map();
    for (const at of ends) {
        for (const [key, row] of standingAt(run, at)) {
            const refused = run.fresh[at]?.has(key) && isRefused(run.fresh[at].get(key), rules);
            const deaths = row.status === 'ok' && !refused ? row.deaths.perHour : Infinity;
            most.set(key, Math.max(deaths, most.get(key) ?? 0));
        }
    }
    const near = [...most]
        .filter(([key, deaths]) => rules.tooDeadly(deaths) && !rules.tooDeadly(deaths / NEAR_LIMIT) && !done(key))
        .sort(([, a], [, b]) => a - b)
        .slice(0, Math.max(0, RELOOKS - [...most.keys()].filter(done).length))
        .map(([key]) => key);
    if (!near.length) return;
    for (const at of ends) {
        const rows = await looks.look(points[at], near.map(placeOf), all);
        for (const row of rows) {
            if (rules.coins) await looks.limit(row);
            firstLook[at].set(row.key, row);
        }
        setNoise(firstLook[at]);
        for (const key of near) run.averaged.add(`${key}|${contentKey(points[at])}`);
    }
}

/** The first look at every point of the way, up to one with no zone on offer; again, with what a refusal left out */
async function lookAlong(run) {
    const { points, rules } = run;
    for (const point of points.keys()) {
        run.at = { phase: 'zones', point, points: points.length };
        run.firstLook[point] = await screen(run, point);
        if (point > 0) await widen(run, point);
        const open = () =>
            rules.offered([...standingAt(run, point)].map(([key, row]) => [key, onSlice(row, row, 0)])).length > 0;
        if (!open()) await relook(run, [point]);
        if (!open()) return;
    }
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

/** Picks in the same zone and charm, stretch by stretch */
function stretchesOf(picks) {
    const groups = [];
    for (const pick of picks) {
        const last = groups.at(-1);
        if (last && last[0].key === pick.key && last[0].slice.charm === pick.slice.charm) last.push(pick);
        else groups.push([pick]);
    }
    return groups;
}

/** One entry a stretch */
function stagesOf(picks, run, confirmed) {
    const { goal, table } = run;
    return stretchesOf(picks).map((group) => {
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
        // Of a checked stage only a checked zone is as good: the first look may have been lucky with its deaths too
        const rivals = rivalsOf(group, run, confirmed).map(({ checked, ahead: _ahead, worth: _worth, ...rival }) => ({
            ...rival,
            tied: rival.tied && (checked || !confirmed),
        }));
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
            coins: coinsOver(group, sum, run.tables),
            sure: rivals.some((rival) => rival.tied) ? 'tied' : 'clear',
            confirmed,
            rivals: rivals.sort(tiedFirst).slice(0, RIVALS),
        };
    });
}

/** The coins of picks, with what is to be said about them: unpriced, a floor, estimated, held to the market */
function coinsOver(picks, { coins, coinsPerHour, coinsNoise }, tables) {
    const rows = [...new Set(picks.flatMap(({ step, key }) => [tables[step]?.get(key), tables[step + 1]?.get(key)]))];
    const named = (field) => [...new Set(rows.flatMap((row) => row?.coins?.[field] ?? []))];
    return {
        known: coins !== null,
        total: coins,
        perHour: coinsPerHour,
        noise: coinsNoise,
        unpriced: named('unpriced'),
        partial: named('partial'),
        estimated: named('estimated'),
        limitedBy: named('limitedBy'),
        unmeasured: named('unmeasured'),
        valuedAt: rows.find((row) => row?.coins)?.coins.valuedAt ?? null,
    };
}

const hridKeys = (levels) =>
    Object.fromEntries(Object.entries(levels).map(([name, level]) => [`/skills/${name}`, level]));

/**
 * The other zones on offer over the same stretch, those as good first and then the closest. Two zones the second check
 * fought are set side by side by it, any other by the first look.
 */
function rivalsOf(group, run, confirmed) {
    const { rules } = run;
    const first = standing(run);
    const [{ key: own, step }] = group;
    const meanOf = (tables, key) => {
        if (group.some((pick) => isDropped(run, pick.step, key, pick.at))) return null;
        const each = group.map((pick) => figuresAt(tables, { ...pick, key }));
        if (each.some((figures) => !figures || rules.tooDeadly(figures.deaths))) return null;
        // With its coins not known it is no rival, but it still says how quick one has to be
        const mean = (field) =>
            each.some((figures) => figures[field] === null)
                ? null
                : add(each, (figures) => figures[field]) / each.length;
        return Object.fromEntries(Object.keys(each[0]).map((field) => [field, mean(field)]));
    };
    const valued = (figures) => (figures && rules.value(figures) !== null ? figures : null);
    const mine = valued(meanOf(run.tables, own));
    if (!mine) return [];
    return rules
        .offered([...(first[step]?.keys() ?? [])].map((key) => [key, meanOf(first, key)]))
        .filter(([key]) => key !== own)
        .map(([key, seen]) => {
            const fresh = confirmed ? valued(meanOf(run.fresh, key)) : null;
            const level = group.every((pick) => run.asGood.has(`${partOf(pick)}|${key}`));
            const [a, b] = fresh ? [mine, fresh] : [valued(meanOf(first, own)) ?? mine, seen];
            return {
                ...placeOf(key),
                behind: 1 - rules.value(b) / rules.value(a),
                tied: level || (!rules.beats(a, b) && !rules.beats(b, a)),
                ahead: !level && rules.beats(b, a),
                worth: rules.value(b),
                checked: fresh !== null,
            };
        })
        .sort(tiedFirst);
}
const tiedFirst = (a, b) => Number(b.tied) - Number(a.tied) || a.behind - b.behind;

/** Fight the zones to be named as good as a stage, or ahead of it, with the fresh seeds too, along that stage */
async function checkRivals(run) {
    const { looks, points, rules } = run;
    const asked = run.points.map(() => new Set());
    for (const group of stretchesOf(run.picks)) {
        const good = rivalsOf(group, run, true)
            .filter((rival) => rival.tied || rival.ahead)
            .sort((a, b) => Number(b.ahead) - Number(a.ahead));
        for (const rival of good.slice(0, RIVALS).filter(({ checked }) => !checked)) {
            for (const { step } of group) for (const point of [step, step + 1]) asked[point].add(placeKey(rival));
        }
    }
    for (const [point, keys] of asked.entries()) {
        if (!keys.size) continue;
        run.at = { phase: 'confirm', point, points: points.length };
        const rows = await checkRows(run, point, keys);
        if (rules.coins) for (const row of rows) await looks.limit(row);
        recheck(run, point, rows);
    }
}

/** The zones the fresh seeds put ahead of a stage's own by more than the noise and on offer all along it, best first */
function leadersOf(group, run) {
    const { rules, fresh } = run;
    const first = standing(run);
    // How quick a zone has to be is set by all there are, by their fresh figures where they have any
    const offeredAt = (pick, key) =>
        rules
            .offered(
                [...first[pick.step].keys()]
                    .filter((each) => !isDropped(run, pick.step, each, pick.at))
                    .map((each) => {
                        const at = { ...pick, key: each };
                        return [each, figuresAt(fresh, at) ?? figuresAt(first, at)];
                    })
            )
            .some(([each]) => each === key);
    return rivalsOf(group, run, true)
        .filter(({ checked, ahead }) => checked && ahead)
        .sort((a, b) => b.worth - a.worth)
        .map(placeKey)
        .filter((key) => group.every((pick) => offeredAt(pick, key)))
        .slice(0, RIVALS);
}

const partOf = ({ step, at }) => `${step}|${at}`;

/**
 * Whether a zone found ahead of a stage's own is so by two more seeds as well. The furthest ahead of several looks
 * better than it is by the seeds that found it, so those alone would send the player to a zone that is no better. One
 * that is not ahead by both is as good; one that kills too often or is not cleared by the new ones is left out.
 */
async function holdsLead(run, group, key) {
    const { looks, points, rules, leadSeeds } = run;
    const tables = [];
    for (const point of new Set(group.flatMap(({ step }) => [step, step + 1]))) {
        run.at = { phase: 'confirm', point, points: points.length };
        const rows = await looks.look(points[point], [group[0].key, key].map(placeOf), leadSeeds);
        if (rules.coins) for (const row of rows) await looks.limit(row);
        tables[point] = setNoise(new Map(rows.map((row) => [row.key, row])));
    }
    const over = (each) => group.map((pick) => figuresAt(tables, { ...pick, key: each }));
    const [mine, theirs] = [over(group[0].key), over(key)];
    const open = (figures) => figures && !rules.tooDeadly(figures.deaths) && rules.value(figures) !== null;
    if (!theirs.every(open)) {
        for (const pick of group) run.dropped.add(`${partOf(pick)}|${key}`);
        return false;
    }
    const sum = (each, read) => add(each, read) / each.length;
    const lead = mine.every(open) ? sum(theirs, rules.value) - sum(mine, rules.value) : 0;
    if (lead > sum(theirs, rules.noise) + sum(mine, (figures) => (figures ? rules.noise(figures) : 0))) return true;
    for (const pick of group) run.asGood.add(`${partOf(pick)}|${key}`);
    return false;
}

/**
 * Check the rivals of every stage, and give the stage to one that is ahead by the seeds that picked its zone and by two
 * more. The new one has its own rivals checked; no part of the way changes hands twice, so it ends.
 */
async function settleRivals(run) {
    const given = new Set();
    for (;;) {
        await checkRivals(run);
        const changes = new Map();
        for (const group of stretchesOf(run.picks)) {
            if (group.some((pick) => given.has(partOf(pick)))) continue;
            for (const key of leadersOf(group, run)) {
                if (!(await holdsLead(run, group, key))) continue;
                for (const pick of group) changes.set(partOf(pick), key);
                break;
            }
        }
        if (!changes.size) return;
        for (const part of changes.keys()) given.add(part);
        const picks = run.picks.map((pick) => ({ ...pick, key: changes.get(partOf(pick)) ?? pick.key }));
        run.picks = await withCoins(run, picks);
    }
}

/** Why no zone is on offer over a step: each zone's row at the end of the step that takes it off the list */
function noZone(run, step) {
    const { rules } = run;
    const ends = [step + 1, step].map((point) => standingAt(run, point) ?? new Map());
    const keys = [...new Set(ends.flatMap((table) => [...table.keys()]))];
    const rows = keys.map((key) => {
        const both = ends.map((table) => table.get(key)).filter(Boolean);
        return both.find((row) => isBlocked(row, rules)) ?? both[0];
    });
    const unpriced = rows.filter((row) => !isBlocked(row, rules) && !row.coins.known);
    if (rules.coins && unpriced.length) {
        const names = new Set(unpriced.flatMap((row) => row.coins.unpriced));
        return { status: 'unpriced', unpriced: [...names], valuedAt: unpriced[0].coins.valuedAt };
    }
    const deadly = rows.filter((row) => row.status === 'ok' && isBlocked(row, rules));
    if (deadly.length) {
        return { status: 'too_deadly', leastDeaths: Math.min(...deadly.map((row) => row.deaths.perHour)) };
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
        if (rows[index].status !== 'ok') {
            const { status, reason } = rows[index];
            run.lostCharms.push({ ...charm.piece, why: 'failed', reason: reason ?? status });
            return [];
        }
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
    return { steps, ways: points, points: points.map((xp) => stateAt(state, xp, table)) };
}

/**
 * Fight the picked zones and today's again with fresh seeds, and pick again from those alone.
 * @returns {Promise<{picks: Object[], refused: boolean}>} `refused`: a zone that was picked is not on offer by them
 */
async function confirm(run, picks) {
    const { looks, steps, rules, today } = run;
    const reach = picks.at(-1).step + 1;
    const wanted = steps.slice(0, reach).map((_step, step) => {
        const here = picks.filter((pick) => pick.step === step).map((pick) => pick.key);
        const from = picks.findLast((pick) => pick.step < step)?.key;
        return new Set([...here, from, today?.key].filter(Boolean));
    });
    for (let point = 0; point <= reach; point++) {
        run.at = { phase: 'confirm', point, points: reach + 1 };
        const asked = [...new Set([...(wanted[point - 1] ?? []), ...(wanted[point] ?? [])])];
        try {
            const rows = await checkRows(run, point, asked);
            if (rules.coins) for (const row of rows) await looks.limit(row);
            recheck(run, point, rows);
        } catch (error) {
            // What is known by now against a zone keeps it out of the choice so far
            if (error?.status === 'stopped') {
                const rows = await checkRows(run, point, asked, looks.told);
                recheck(
                    run,
                    point,
                    rows.filter((row) => isBlocked(row, rules))
                );
            }
            throw error;
        }
    }
    // Refused by a row of its own, a zone is out by that row; else it is too slow beside a quicker one, and is taken off
    // the step. The first look may have refused the quicker one: it counts by its fresh rows, or neither would be on offer
    const lost = picks.filter(({ step, at, key }) => {
        const entries = [...wanted[step]].map((each) => [each, figuresAt(run.fresh, { step, at, key: each })]);
        return !rules.offered(entries).some(([each]) => each === key);
    });
    for (const { step, at, key } of lost) {
        const own = figuresAt(run.fresh, { step, at, key });
        if (!own || rules.tooDeadly(own.deaths) || rules.value(own) === null) continue;
        run.dropped.add(`${step}|${at}|${key}`);
        const beside = rules.offered(
            [...wanted[step]].map((each) => [each, figuresAt(run.fresh, { step, at, key: each })])
        );
        for (const [each] of beside) run.recast.add(each);
    }
    return {
        refused: lost.length > 0,
        picks: pickZones(steps.slice(0, reach), run.fresh, rules, today?.key, (step, key) => wanted[step].has(key)),
    };
}

/**
 * The zones of the way: picked from the first look and checked with fresh seeds. Where those refuse a pick (not
 * cleared, too many deaths), the points are looked at again without it, and the next best is picked and checked, until
 * every pick stands. Leaves `run.picks` and `run.tables` as they were checked.
 *
 * It ends: a refused pick is off its step for good, by the fresh rows it counts by from then on or by being taken off
 * (`run.dropped`), and there are only so many zones and steps.
 * @returns {Promise<Object|null>} What `settle` made of them; null when nothing is on offer
 */
async function choose(run, settle) {
    const { rules, steps, today } = run;
    for (;;) {
        run.picks = pickZones(
            steps,
            standing(run),
            rules,
            today?.key,
            (step, key, at) => !isDropped(run, step, key, at)
        );
        if (!run.picks.length) return null;
        const { picks, refused } = await confirm(run, run.picks);
        if (!refused) {
            run.tables = run.fresh;
            run.picks = await withCoins(run, picks);
            if (!run.picks.length) return null;
            run.checked = true;
            await settleRivals(run);
            return settle(run.picks, true);
        }
        await lookAlong(run);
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
    const { looks, table, today, request, rules } = run;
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
    const tables = [];
    let atLeast = false;
    for (const [point, at] of points.entries()) {
        run.at = { phase: 'stay', point, points: points.length };
        const [row] = await looks.look(at, [placeOf(today.key)], checkSeeds(run, at, today.key));
        if (row.status !== 'ok') return { ...none, status: row.status, reason: row.reason };
        await looks.limit(row);
        tables.push(setNoise(new Map([[row.key, row]])));
        if (point > 0) {
            const { slices, at: along } = steps[point - 1];
            slices.forEach((slice, index) => {
                const pick = { key: row.key, step: point - 1, slice, at: along[index] };
                picks.push({ ...pick, figures: figuresAt(tables, pick) });
            });
        }
        atLeast = !rules.coins && point < points.length - 1 && totals(picks).hours >= routeHours * STAY_FACTOR;
        if (atLeast) break;
    }
    const sum = totals(picks);
    const coins = coinsOver(picks, sum, tables);
    run.stayDoubts = doubtsOver(picks, tables);
    return {
        ...place,
        status: 'ok',
        hours: sum.hours,
        hoursNoise: sum.hoursNoise,
        /** Longer than `hours`: it was not followed to the goal */
        atLeast,
        coins: { ...coins, total: atLeast ? null : coins.total },
        deathsPerHour: sum.deathsPerHour,
        tooDeadly: picks.some(({ figures }) => rules.tooDeadly(figures.deaths)),
    };
}

/**
 * What the coins of picks rest on that is not known, an hour, by why and item: the chests with a content nothing prices,
 * what the drops with no measured market bring in, what the food and drinks at an estimated price cost.
 */
function doubtsOver(picks, tables) {
    const hours = add(picks, hoursOf);
    const doubts = { partial: {}, unmeasured: {}, estimated: {} };
    const put = (why, hrid, amount) => (doubts[why][hrid] = (doubts[why][hrid] || 0) + amount);
    for (const pick of picks) {
        for (const [end, part] of [
            [0, 1 - pick.at],
            [1, pick.at],
        ]) {
            const { coins } = tables[pick.step + end].get(pick.key);
            const share = (part * hoursOf(pick)) / hours;
            const sold = (hrid, field) => (coins.sells.find(({ itemHrid }) => itemHrid === hrid)?.[field] || 0) * share;
            for (const hrid of coins.partial) put('partial', hrid, sold(hrid, 'unitsPerHour'));
            for (const hrid of coins.unmeasured ?? []) put('unmeasured', hrid, sold(hrid, 'revenuePerHour'));
            for (const [hrid, cost] of Object.entries(coins.estimatedCosts)) put('estimated', hrid, cost * share);
        }
    }
    return doubts;
}

/**
 * What the route's lead in coins may come to, from the least to the most, for what is not known of either side. An item
 * counts for what one side has more of than the other.
 * @returns {{low: number, high: number, against: Object[], forIt: Object[]}} `against`, `forIt`: the items that lower
 *   and raise it, `{why, side, itemHrid}`
 */
function leadOf(ahead, mine, theirs) {
    const lead = { low: ahead, high: ahead, against: [], forIt: [] };
    for (const why of ['partial', 'unmeasured', 'estimated']) {
        for (const itemHrid of new Set([...Object.keys(mine[why]), ...Object.keys(theirs[why])])) {
            const [here, there] = [mine[why][itemHrid] || 0, theirs[why][itemHrid] || 0];
            const more = here - there;
            const same = why === 'unmeasured' ? 0 : SAME_AMOUNT;
            if (Math.abs(more) <= same * Math.max(here, there)) continue;
            const row = { why, itemHrid, side: here && there ? 'both' : here ? 'route' : 'stay' };
            const lower = (amount) => {
                lead.low -= amount;
                lead.against.push(row);
            };
            const raise = (amount) => {
                lead.high += amount;
                lead.forIt.push(row);
            };
            // The content is worth nothing, or any amount
            if (why === 'partial') (more > 0 ? raise : lower)(Infinity);
            // The market takes all of it, as counted, or none
            else if (why === 'unmeasured') (more > 0 ? lower : raise)(Math.abs(more));
            // The price is anything from nothing to twice the estimate
            else [lower, raise].forEach((move) => move(Math.abs(more)));
        }
    }
    return lead;
}

/** The rows of {@link leadOf} with the items of one reason and side together */
function unsureOf(rows) {
    const groups = new Map();
    for (const { why, side, itemHrid } of rows) {
        const key = `${why}|${side}`;
        if (!groups.has(key)) groups.set(key, { why, side, items: new Set() });
        groups.get(key).items.add(itemHrid);
    }
    return [...groups.values()].map((group) => ({ ...group, items: [...group.items] }));
}

/**
 * Whether the route is worth leaving today's zone or charm for
 * @returns {{verdict: Verdict, unsure: Object[]}}
 */
function judge(run, picks, sum, here) {
    const { request, today } = run;
    const say = (verdict, unsure = []) => ({ verdict, unsure });
    if (!today) return say('no_baseline');
    if (here.status === 'never') return say('only_route');
    if (here.status !== 'ok') return say('stay_unknown');
    if (picks.every(({ key, slice }) => key === today.key && slice.charm.worn)) return say('same');
    if (here.tooDeadly) return say('only_route');
    const coins = request.objective === 'coins';
    if (coins && !here.coins.known) return say('stay_unknown');
    const [ahead, noise] = coins
        ? [sum.coinsPerHour - here.coins.perHour, sum.coinsNoise + here.coins.noise]
        : [here.hours - sum.hours, here.hoursNoise + sum.hoursNoise];
    const lead = coins ? leadOf(ahead, doubtsOver(picks, run.tables), run.stayDoubts) : { low: ahead, high: ahead };
    if (lead.low > noise) return say('better');
    if (lead.high < -noise) return say('worse');
    if (lead.low >= -noise && lead.high <= noise) return say('tie');
    const turned = ahead > noise ? lead.against : ahead < -noise ? lead.forIt : [...lead.against, ...lead.forIt];
    return say('not_comparable', unsureOf(turned));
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

const charmOf = (state) => state.kits[COMBAT].equipment[CHARM_SLOT] ?? null;
const abilityLevels = (state) => state.combat.abilities.map((ability) => ability?.level ?? 0);

/** Everything about the fighter but its charm and its levels, as text */
function gearKey(state) {
    const { [CHARM_SLOT]: _charm, ...equipment } = state.kits[COMBAT].equipment;
    return contentKey({
        ...state,
        skills: {},
        kits: { ...state.kits, [COMBAT]: { ...state.kits[COMBAT], equipment } },
        combat: {
            ...state.combat,
            abilities: state.combat.abilities.map((ability) => ability && { ...ability, level: 0 }),
        },
    });
}

/** What a route rests on, to tell later whether it still holds */
const routeBasis = (state) => ({
    takenAt: state.takenAt,
    characterId: state.characterId,
    fighter: state.combat.from,
    gear: gearKey(state),
    charm: charmOf(state),
    abilities: abilityLevels(state),
});

/**
 * Whether the fighter is another one than the route was worked out with. Following the route does not make it one: its
 * own charms, the levels the fighting brings and where the gear is read from do not count.
 */
function hasOtherGear({ basis, charms = [] }, state) {
    if (basis.gear !== gearKey(state)) return true;
    const named = [basis.charm, ...charms.map(({ piece }) => piece)].map((piece) => piece && pieceKey(piece));
    const charm = charmOf(state);
    if (!named.includes(charm && pieceKey(charm))) return true;
    return abilityLevels(state).some((level, slot) => Math.abs(level - basis.abilities[slot]) > ABILITY_DRIFT);
}

/**
 * What the fight assumes that the player does not have: pieces the loadout names that are not owned, with what is worn
 * in their place, and food and drinks out of stock, which are fought with all the same
 */
function kitOf(state) {
    const { equipment, missing = [], missingDrinks = [] } = state.kits[COMBAT];
    const held = new Set(state.items.filter(({ count }) => count > 0).map(({ itemHrid }) => itemHrid));
    const named = [...state.combat.food, ...state.combat.drinks].filter(Boolean).map(({ hrid }) => hrid);
    return {
        missing: missing.map(({ slot, ...wanted }) => ({ slot, wanted, instead: equipment[slot] ?? null })),
        outOfStock: [...new Set([...named.filter((hrid) => !held.has(hrid)), ...missingDrinks])],
    };
}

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
 *   `otherGear`: gear, food, abilities, rooms or buffs are not those it was worked out with. Levels are expected to move,
 *   and the charms the route names to go on
 */
export function routeAge(route, state, now = Date.now()) {
    const { basis } = route;
    const ageMs = Math.max(0, now - basis.takenAt);
    return {
        ageMs,
        stale: ageMs >= STALE_AFTER_MS,
        otherGear: hasOtherGear(route, state),
        otherCharacter: String(basis.characterId) !== String(state.characterId),
        passed: passedOf(route, state),
    };
}

/** What to do; nothing is said for a verdict that is not here */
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
        /** For `not_comparable`: `{why: 'partial'|'unmeasured'|'estimated', side: 'route'|'stay'|'both', items}` */
        unsure: [],
        plan: null,
        /** `{missing: [{slot, wanted, instead}], outOfStock: [hrid]}`: of the kit, what the player does not have */
        kit: kitOf(state),
        endingBuffs: [],
        warnings: [],
        basis: routeBasis(state),
        /** `fights` made by this search, `reused` from an earlier one */
        looked: { fights: 0, reused: 0, places: 0, points: [] },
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
        /** Two that neither look has used */
        leadSeeds: [1, 2].map((next) => Math.max(...seeds, ...confirmSeeds) + next),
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
        /** The rows the picks rest on, by point: `fresh`, or the first look's for a run stopped before it was checked */
        tables: [],
        firstLook: [],
        /** The second check's, and the zones it refused, whose rows there count: {@link standingAt} */
        fresh: [],
        recast: new Set(),
        /** Zones judged by the average of every seed, each with the state it is for: {@link relook} */
        averaged: new Set(),
        /** Zones taken off a part of a step for another reason, as `step|at|zone` */
        dropped: new Set(),
        /** Zones ahead of a stage's own by the second check alone, as `step|at|zone`: {@link holdsLead} */
        asGood: new Set(),
        /** Every pick stands by the second check */
        checked: false,
        lostCharms: [],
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
            coins: coinsOver(picks, sum, run.tables),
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
        left.push(...run.lostCharms);
        const funds = state.coins ?? 0;
        const spend = Math.min(funds, asked.charmBudget ?? funds);
        const path = routePath({ xp: asked.xp, goal, charms: run.charms, table, budget: spend });
        if (!path) return { ...result, status: 'not_trained' };
        result.notOffered.charms = [...left, ...outOfReach(run.charms, path, funds, spend, table)];
        Object.assign(run, layOut(run, state, path));

        phase = 'zones';
        await lookAlong(run);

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
        Object.assign(result, judge(run, picks, sum, result.stay));
        result.plan = PLAN[result.verdict] ?? null;
        return result;
    } catch (error) {
        const status =
            error instanceof RouteEnd ? error.status : error?.problem === 'character' ? 'character_changed' : null;
        if (!status) throw error;
        // Nothing of the character that left is shown to the one that came
        if (status === 'character_changed') return { status, stages: [], verdict: null, plan: null };
        if (status === 'stopped' && phase === 'confirm' && run.checked) settle(run.picks, true);
        else if (status === 'stopped' && phase !== 'stay' && run.firstLook.length > 0) {
            // The choice so far, not checked and not compared with staying. Stopped half way through a second look, rows
            // were added that have no noise yet
            [...run.firstLook, ...run.fresh].forEach(setNoise);
            run.tables = standing(run);
            // Out at either end of a step, a zone is off all of it, and so is a higher tier of one that kills too often or
            // is not cleared: it does no better, and nobody asked it yet
            for (const [step, { at }] of run.steps.entries()) {
                const known = [step, step + 1].flatMap((point) => [...(run.fresh[point]?.values() ?? [])]);
                const out = known.filter((row) => isRefused(row, run.rules));
                for (const key of new Set(
                    [step, step + 1].flatMap((point) => [...(run.tables[point]?.keys() ?? [])])
                )) {
                    const { zoneHrid, difficultyTier } = placeOf(key);
                    const barred = out.some(
                        (row) =>
                            row.key === key ||
                            (row.zoneHrid === zoneHrid &&
                                row.difficultyTier < difficultyTier &&
                                isBlocked(row, run.rules))
                    );
                    if (barred) for (const each of at) run.dropped.add(`${step}|${each}|${key}`);
                }
            }
            const allowed = (step, key, at) => !isDropped(run, step, key, at);
            settle(pickZones(run.steps, run.tables, run.rules, today?.key, allowed), false);
        }
        return { ...result, ...error.detail, status, stoppedIn: status === 'stopped' ? phase : undefined };
    } finally {
        result.warnings.push(...run.looks.warnings);
        result.looked.fights = run.looks.fought();
        result.looked.reused = run.looks.reused();
        result.looked.places = run.firstLook[0]?.size ?? 0;
        result.looked.points = run.firstLook.map((_rows, point) => goalLevel(goal, levelsOf(run.ways[point], table)));
        if (run.firstLook.length) result.notOffered.zones = leftOut(standingAt(run, 0), run.rules);
    }
}
