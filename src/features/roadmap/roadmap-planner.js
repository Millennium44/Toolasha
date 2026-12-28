/**
 * The account roadmap's plan: what to buy over the next days so that net worth grows the most, against carrying on
 * without buying anything.
 *
 * The plan is the better of two rules (`payback` and `rollout` in the model), or the best of every order when there
 * are few enough choices. Every step in it earns back its price before the end at the player's own prices, in coins and
 * in what gear sells for: net worth counts a house room at its cost, so a room that never pays would look like a gain.
 * Those are told apart, in `notPaidBack`. The plan is then walked again at every set of prices with every other income, and
 * each of those with the running buffs ending, and what is told about it is the range over all those walks:
 *
 * - `next`: one purchase, the first in the plan that nothing speaks against: it earns back what it costs in every walk,
 *   in the plan and bought alone, and comes first (or within 1% of first) under every set of prices. None when the
 *   whole plan is not ahead in every walk
 * - `then`: purchases that earn back what they cost in every walk, also ahead of all that may lose, and whose order among
 *   themselves moves the gain by 1% at most, at the player's own prices
 * - `inOrder`: the same, but best bought in the order given, or one alone. Only in a plan that is ahead in every walk
 * - `later`: what may lose, and what has to come after one of those
 *
 * An end is compared with an end under the same prices. Two bands that overlap on the chart can still be a clear gain,
 * because a week of low prices lowers both.
 *
 * Nothing unknown counts as nothing: what has no price is listed in `notPriced`, `notJudged`, `skills[].unpriced` and
 * `notCounted`, and never planned.
 *
 * @typedef {import('./roadmap-model.js').RoadmapAdapters} RoadmapAdapters
 * @typedef {import('../../utils/account-state.js').AccountState} AccountState
 * @typedef {import('../../utils/account-state.js').Purchase} Purchase
 *
 * @typedef {{low: number|null, mid: number, high: number|null}} Range - `low` null: not known under some prices
 *
 * @typedef {Object} RoadmapStep
 * @property {string} id
 * @property {Purchase} purchase - At the player's own prices
 * @property {'next'|'then'|'inOrder'|'later'} group
 * @property {Range} netCost - After what is held and what the old piece sells for
 * @property {Range} day - Days from now; `high` null when it is never reached under some prices
 * @property {Range} worth - Net worth lost by leaving it out
 * @property {Range} sellable - The same without what goes into rooms
 * @property {boolean} paysBack - Whether it earns back its cost before the end in every walk. At the player's own prices
 *   every step does
 * @property {string[]} doubts - Why it is a close call: 'crosses-zero', 'not-priced', 'not-reached', 'buffs' (does
 *   not pay once a counted buff has ended), 'buff-unknown' (one ends whose size cannot be taken off). Empty when it is not
 *   one
 * @property {boolean} resaleUnknown - Gear that cannot be sold, or that nobody bids on under some prices: counted at
 *   nothing there, so it may be worth more than shown
 * @property {boolean} thin - Something on its bill barely trades
 * @property {Array<Object>} sold - Pieces it replaces that are sold, `kept` those that are not and why, `used` what it
 *   takes from the bag
 */

import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { ambientKey, expiringWithin } from '../../utils/account-state.js';
import { getItemDetailResolved } from '../../utils/talisman-belt-aliases.js';
import { BELT_LOCATION, talismanBonusesOf } from '../../utils/talisman-bonuses.js';
import { withProfitPricingMode } from '../../utils/market-data.js';
import { resolveItemPrice } from '../../utils/profit-helpers.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { helpsSkill } from '../skilling-optimizer/skilling-optimizer-engine.js';
import { pricingInputs } from '../planner/pricing-inputs.js';
import {
    betterRule,
    createWorld,
    EVERY_ORDER_LIMIT,
    everyOrder,
    meets,
    rateAt,
    readyAfter,
    skillOf,
    startRun,
    tidy,
    trailOf,
    valueOf,
    variantOf,
    walkOrder,
    walkTrail,
    whenBuyable,
} from './roadmap-model.js';
import {
    gearCost,
    isIronCow,
    PLANNED_SKILLS,
    plannedSkillOf,
    skillingNotCounted,
    skillingPurchases,
    skillingRates,
    skillingRateTable,
} from './skilling-adapter.js';

/** Orders this close to each other, as a share of the plan's gain, are the same */
const TIE = 0.01;
/** Purchases that may go into the "in any order" group: every order of it is walked */
const TIE_GROUP = 4;
/** How long a run goes on before it looks whether the prices moved */
const LOOK_MS = 1000;
/** Times the figures are read again because something moved while they were read */
const STEADY_TRIES = 3;
/**
 * How many times what the account makes now {@link planBasis} looks at the market's limit for. The limit may only start
 * to hold with a plan's gear on, and gear, rooms and drinks together do not make five times as much.
 */
const MADE_LATER = 5;
const SLICE_MS = 12;
const HOUR_MS = 3_600_000;
/** How far sale prices moved in the four days of price files measured on 2026-12-27, until a longer measurement */
export const SALE_CUT = 0.15;

/** Buffs whose end takes the same share off everything a skill makes, and what that touches */
const SIZED_BUFFS = {
    '/buff_types/efficiency': ['gold', 'xp'],
    '/buff_types/action_speed': ['gold', 'xp'],
    '/buff_types/gathering': ['gold'],
    '/buff_types/rare_find': ['gold'],
    '/buff_types/essence_find': ['gold'],
    '/buff_types/wisdom': ['xp'],
};

const range = (values) => {
    const known = values.filter((value) => value !== null);
    const whole = known.length === values.length;
    return { low: whole ? Math.min(...known) : null, mid: values[0], high: Math.max(...known) };
};

/** The scheduled skills that have a kit */
const scheduled = (state) =>
    Object.entries(state.schedule?.shares || {})
        .filter(([actionType, share]) => share > 0 && state.kits[actionType])
        .map(([actionType]) => actionType);

// --- What it is told -----------------------------------------------------------------------------------------------

/**
 * The buffs that end inside the plan, as what their end takes off the skills it touches: the most it could, as if the
 * skill had no other bonus of that kind.
 * @returns {{cuts: Array<Object>, unknown: Array<Object>}} `unknown`: rows whose size cannot be taken off like that
 */
function endingBuffs(state, rows) {
    const cuts = [];
    const unknown = [];
    for (const row of rows) {
        // An end nobody stated may be now
        const at = row.endsAt == null ? 0 : Math.max(0, (row.endsAt - state.takenAt) / HOUR_MS);
        const cut = { at, actionTypes: row.actionTypes, gold: 1, xp: 1 };
        let sized = row.buffs.length > 0;
        for (const { typeHrid, flatBoost = 0, ratioBoost = 0 } of row.buffs) {
            const size = flatBoost + ratioBoost;
            const touched = SIZED_BUFFS[typeHrid];
            if (!touched || !(size >= 0)) sized = false;
            else for (const what of touched) cut[what] /= 1 + size;
        }
        if (sized) cuts.push(cut);
        else unknown.push(row);
    }
    return { cuts, unknown };
}

/**
 * A purchase at this set of prices: gear can be made dearer, and what it pushes out brings what `salePrice` says. The
 * offer's own figure follows the player's pricing mode, and a piece bought at one figure and sold at a higher one would
 * make a profit out of being replaced.
 */
function atPricing(purchase, pricing, world) {
    let { cost, replaces } = purchase;
    replaces = replaces?.map((row) => {
        const price = Number.isFinite(row.sellPrice) ? world.run(() => world.adapters.salePrice(row)) : null;
        return { ...row, sellPrice: Number.isFinite(price) ? price * (1 - world.saleCut) : null };
    });
    if (pricing.gearPrice && purchase.kind === 'gear' && cost.known) {
        const lines = cost.lines.map((line) => ({ ...line, unitPrice: pricing.gearPrice(line) }));
        const coins = lines.reduce((sum, line) => sum + line.count * line.unitPrice, 0);
        cost = { ...cost, coins, lines };
    }
    return { ...purchase, cost, replaces };
}

// --- One set of prices ---------------------------------------------------------------------------------------------

/**
 * What an order leaves in coins and in what the gear would sell for. Rooms cannot be sold, so what goes into one has to
 * come back: orders are compared by this, and no step of a plan takes away from it.
 */
function* orderValue({ world, start }, order) {
    return valueOf(yield* walkOrder(world, start, order), start).sellable;
}

/** The best plan at one set of prices, with no step that does not earn back its price */
function* bestOrder({ world, start }, purchases) {
    if (purchases.length > EVERY_ORDER_LIMIT) return yield* betterRule(world, start, purchases);
    const { order } = yield* everyOrder(world, start, purchases);
    // The first of two equals can hold a step that is worth nothing
    return { order: (yield* tidy(world, start, order)).order, rule: 'every-order' };
}

/** A plan walked at one set of prices: its end, carrying on's, and what each step adds */
function* judge(scene, order) {
    const { world, start } = scene;
    const priced = order.filter(Boolean);
    const run = yield* walkOrder(world, start, priced, true);
    const carry = yield* walkOrder(world, start, [], true);
    const whole = valueOf(run, start);
    const steps = [];
    for (const purchase of order) {
        const bought = purchase && run.bought.find(({ id }) => id === purchase.id);
        if (!bought) {
            steps.push(null);
            continue;
        }
        const others = priced.filter((other) => other !== purchase);
        const without = valueOf(yield* walkOrder(world, start, others), start);
        steps.push({
            ...bought,
            worth: whole.netWorth - without.netWorth,
            sellable: whole.sellable - without.sellable,
        });
        yield;
    }
    return { run, carry, steps, plan: whole, stay: valueOf(carry, start) };
}

/** Net worth at an hour of a traced run */
function netWorthAt({ points }, start, hour) {
    const at = points.findLastIndex(({ t }) => t <= hour);
    const now = valueOf(points[at], start).netWorth;
    const next = points[at + 1];
    if (!next || next.t <= points[at].t) return now;
    const part = (hour - points[at].t) / (next.t - points[at].t);
    return now + (valueOf(next, start).netWorth - now) * part;
}

// --- Groups --------------------------------------------------------------------------------------------------------

function* ordersOf(rows) {
    if (rows.length < 2) yield rows;
    for (const row of rows) {
        if (rows.length < 2) return;
        for (const rest of ordersOf(rows.filter((other) => other !== row))) yield [row, ...rest];
    }
}

/**
 * The sure steps that can be bought ahead of every one that may lose, in their own order. One that depends on a step
 * that may lose, pays only after it, or ahead of it would cost the plan more than 1% of its gain in some walk, is not
 * among them.
 * @param {Array<Object>} walks - Scenes; the player's own prices first
 * @param {Object[]} order
 * @param {Array<Object>} verdicts - Of `order`, one a walk
 * @param {Object[]} lead - Bought before them
 * @param {Set<string>} sure - Ids that earn back their price in every walk
 */
function* aheadOfClose(walks, order, verdicts, lead, sure) {
    function* holds(ahead, rows) {
        for (const [i, { world, start, byId }] of walks.entries()) {
            const { plan, stay, run: was } = verdicts[i];
            const priced = rows.map(({ id }) => byId.get(id)).filter(Boolean);
            const run = yield* walkOrder(world, start, priced);
            const value = valueOf(run, start).sellable;
            if (run.bought.length < was.bought.length) return false;
            if (value < plan.sellable - TIE * Math.max(0, plan.sellable - stay.sellable)) return false;
            for (const { id } of ahead) {
                const others = priced.filter((row) => row.id !== id);
                if (!(value > valueOf(yield* walkOrder(world, start, others), start).sellable)) return false;
            }
        }
        return true;
    }

    let ahead = lead;
    for (const purchase of order) {
        if (!sure.has(purchase.id) || ahead.includes(purchase)) continue;
        const needs = order.find(({ id }) => id === purchase.after);
        if (needs && !ahead.includes(needs)) continue;
        const tried = [...ahead, purchase];
        const rows = [...tried, ...order.filter((row) => !tried.includes(row))];
        if (rows.every((row, i) => row === order[i]) || (yield* holds(tried, rows))) ahead = tried;
    }
    return ahead.slice(lead.length);
}

/**
 * The steps, from the front of what is left, that can be bought in any order: at these prices no order of them costs
 * more than 1% of the gain. The ones not `sure` stay behind them.
 * @param {Object} scene
 * @param {Object[]} order
 * @param {number} first - How many of `order` are bought before them
 * @param {Object[]} sure - Those that may be among them
 */
function* anyOrder(scene, order, first, sure) {
    const lead = order.slice(0, first);
    const rest = order.slice(first);
    const value = yield* orderValue(scene, scene.order);
    const least = value - TIE * (value - (yield* orderValue(scene, [])));
    let group = [];
    for (const purchase of rest) {
        if (group.length === TIE_GROUP) break;
        if (!sure.includes(purchase)) continue;
        const tried = [...group, purchase];
        const others = rest.filter((row) => !tried.includes(row));
        let holds = true;
        for (const some of ordersOf(tried)) {
            const run = yield* walkOrder(scene.world, scene.start, [...lead, ...some, ...others]);
            // All of them bought, and the end no worse
            holds &&= run.bought.length === order.length && valueOf(run, scene.start).sellable >= least;
            if (!holds) break;
        }
        if (holds) group = tried;
    }
    // One alone has no order to be free in
    return group.length > 1 ? group : [];
}

/**
 * The order with the surest bargains first: where the order hardly matters, what is sure to bring back the most for
 * each coin of its price is bought before the rest. A purchase moves forward only when
 * - in every walk everything is still bought and the end is within 1% of the gain of where `order` had it
 * - at the player's own prices every step still earns back its price: a small one can fall below that inside the 1%
 * - it does not wait, for coins or a level, ahead of one that can be bought at once
 * - it does not depend on one it would pass
 * @param {Array<Object>} walks - Scenes; the player's own prices first
 * @param {Object[]} order
 * @param {Array<Object>} verdicts - Of `order`, one a walk
 */
function* surestFirst(walks, order, verdicts) {
    const [main] = walks;
    const scores = new Map(
        order.map((purchase, i) => {
            const back = verdicts.map((verdict) => verdict.steps[i]?.sellable ?? -Infinity);
            return [purchase.id, Math.min(...back) / Math.max(1, purchase.cost.coins)];
        })
    );
    const priced = (walk, rows) => rows.map(({ id }) => walk.byId.get(id)).filter(Boolean);
    const floors = verdicts.map(({ plan, stay, run }) => ({
        bought: run.bought.length,
        least: plan.sellable - TIE * Math.max(0, plan.sellable - stay.sellable),
    }));
    function* holds(rows) {
        let whole = 0;
        for (const [i, walk] of walks.entries()) {
            const run = yield* walkOrder(walk.world, walk.start, priced(walk, rows));
            const value = valueOf(run, walk.start).sellable;
            if (run.bought.length < floors[i].bought || value < floors[i].least) return false;
            if (walk === main) whole = value;
        }
        for (const row of rows) {
            const others = rows.filter((other) => other !== row);
            if (!(whole > (yield* orderValue(main, others)))) return false;
        }
        return true;
    }

    let current = order;
    for (let at = 0; at < current.length - 1; at++) {
        const lead = current.slice(0, at);
        const rest = current.slice(at);
        const better = rest
            .filter((row) => scores.get(row.id) > scores.get(rest[0].id))
            .filter((row) => !rest.some(({ id }) => id === row.after))
            .sort((a, b) => scores.get(b.id) - scores.get(a.id));
        if (!better.length) continue;
        const ready = yield* readyAfter(main.world, main.start, lead, rest);
        for (const row of better) {
            const passed = rest.slice(0, rest.indexOf(row));
            if (!ready.includes(row) && passed.some((other) => ready.includes(other))) continue;
            const tried = [...lead, row, ...rest.filter((other) => other !== row)];
            if (!(yield* holds(tried))) continue;
            current = tried;
            break;
        }
    }
    return current;
}

/** Whether a purchase comes first, or within 1% of it, in the plan these prices would give */
function* comesFirst(scene, id) {
    const own = scene.order;
    if (own[0]?.id === id) return true;
    const purchase = scene.byId.get(id);
    if (!purchase) return false;
    const best = yield* orderValue(scene, own);
    const led = yield* orderValue(scene, [purchase, ...own.filter((other) => other.id !== id)]);
    return led >= best - TIE * (best - (yield* orderValue(scene, [])));
}

/** Whether a purchase earns back its price in every walk when nothing else is bought */
function* paysAlone(walks, id) {
    for (const walk of walks) {
        const purchase = walk.byId.get(id);
        if (!purchase || !((yield* orderValue(walk, [purchase])) > (yield* orderValue(walk, [])))) return false;
    }
    return true;
}

/**
 * The rooms the plan leaves out because they do not earn back their price before the end, and by how much. Net worth
 * counts a room at its cost, so nothing else would say so. A room that cannot be had before the end is not among them.
 * @returns {Generator<undefined, Array<{id: string, purchase: Purchase, price: number, short: number}>>} `short`: how
 *   much less the plan ends with, in coins and gear, with the room in it: bought as soon as it can be or after
 *   everything else, whichever costs less
 */
function* unpaidRooms(scene, purchases) {
    const rows = [];
    const plan = { order: scene.order, value: yield* orderValue(scene, scene.order) };
    // The plan with each room in it, for the level after it
    const having = new Map();
    for (const purchase of purchases) {
        if (purchase.kind !== 'room' || scene.order.includes(purchase)) continue;
        const before = having.get(purchase.after) ?? plan;
        const from = before.order.findIndex(({ id }) => id === purchase.after) + 1;
        let best = null;
        for (const at of new Set([from, before.order.length])) {
            const order = [...before.order.slice(0, at), purchase, ...before.order.slice(at)];
            const run = yield* walkOrder(scene.world, scene.start, order);
            if (!run.bought.some(({ id }) => id === purchase.id)) continue;
            const value = valueOf(run, scene.start).sellable;
            if (!best || value > best.value) best = { order, value };
        }
        if (!best) continue;
        having.set(purchase.id, best);
        // One that pays, on a level before it that does not, is short by what the two are
        const short = (best.value < before.value ? before.value : plan.value) - best.value;
        if (short > 0) rows.push({ id: purchase.id, purchase, price: purchase.cost.coins, short });
    }
    return rows;
}

// --- The plan ------------------------------------------------------------------------------------------------------

/** One set of prices, with the account at its start and everything on offer */
function* openScene(state, adapters, pricing, { horizonHours, actionTypes, filter, excluded }, sameAs = null) {
    const world = createWorld(state, adapters, {
        hours: horizonHours,
        actionTypes,
        pricing,
        otherPerDay: state.otherIncomePerDay?.value || 0,
        sameAs,
        countRooms: false,
    });
    const start = startRun(world, state);
    yield;
    const offers = world.run(() => adapters.purchases(start.account, horizonHours, { excluded }));
    yield;
    const offered = filter(offers).map((purchase) => atPricing(purchase, pricing, world));
    yield;
    return { pricing, world, start, offered, byId: new Map(offered.map((purchase) => [purchase.id, purchase])) };
}

/** What each skill does and makes, and what could not be read of it */
function* describeSkills({ world, start }, plan) {
    const trail = yield* walkTrail(world, start);
    return world.skills.map((skill) => {
        const levels = [start, trail.at(-1).run, plan ?? trail.at(-1).run].map(
            (run) => run.levels.get(skill.skillHrid).level
        );
        const at = (run) => rateAt(world, run.account, skill, run.levels.get(skill.skillHrid).level);
        const now = at(start);
        const switches = [];
        for (const { run } of trail) {
            const { actionHrid } = at(run);
            if (actionHrid !== (switches.at(-1)?.actionHrid ?? null)) switches.push({ day: run.t / 24, actionHrid });
        }
        const namedIn = (name) => [
            ...new Map(trail.flatMap(({ run }) => at(run)[name]).map((row) => [row.actionHrid, row])).values(),
        ];
        return {
            actionType: skill.actionType,
            part: skill.part,
            known: now.known,
            actionHrid: now.actionHrid,
            goldPerHour: now.known ? now.gold : null,
            losesGold: now.known && now.gold < 0,
            // Both lines move to a better action as levels come: free, and no purchase's doing
            switches,
            unpriced: namedIn('unpriced'),
            // What it makes has a price, and nobody bids on it or none was traded in the last hour
            unsold: namedIn('unsold'),
            levels: { now: levels[0], carry: levels[1], plan: levels[2] },
            countsUpgradeCrafts: now.countsUpgradeCrafts,
        };
    });
}

/** Owned gear both lines put on first, by skill and slot */
function describeWorn(state, start) {
    const rows = [];
    for (const [actionType, kit] of Object.entries(start.account.kits)) {
        const before = state.kits[actionType].equipment;
        for (const [slot, piece] of Object.entries(kit.equipment)) {
            const old = before[slot];
            if (old?.itemHrid === piece.itemHrid && old.enhancementLevel === piece.enhancementLevel) continue;
            rows.push({ actionType, slot, ...piece });
        }
    }
    return rows;
}

/** The ending without a plan, and why */
function emptyEnding(scene, priced, notPriced) {
    if (!priced.length) return { status: notPriced.length ? 'purchases-unpriced' : 'nothing-to-buy' };
    const trail = trailOf(scene.world, scene.start);
    if (priced.some((purchase) => whenBuyable(scene.world, trail, purchase))) return { status: 'nothing-worth-buying' };
    // The levels it ends with are the highest there will be. A second room level has none to wait for, only the first
    const forLevel = priced.filter(({ requires }) => !meets(trail.at(-1).run, requires)).length;
    return { status: 'out-of-reach', outOfReach: { coins: priced.length - forLevel, level: forLevel } };
}

function* compute(state, adapters, { horizonHours, pricings, filter, excluded, onProgress }) {
    const wanted = scheduled(state);
    const actionTypes = wanted.filter((actionType) => adapters.plans?.(actionType) ?? true);
    // One on a scheduled skill the roadmap does not plan is in none of its figures
    const ending = expiringWithin(state, horizonHours).filter(
        (row) => !row.actionTypes || row.actionTypes.some((actionType) => actionTypes.includes(actionType))
    );
    const result = {
        status: 'plan',
        horizonHours,
        takenAt: state.takenAt,
        characterId: state.characterId,
        skills: [],
        wearFirst: [],
        steps: [],
        gain: null,
        days: [],
        notPriced: [],
        notJudged: [],
        notPaidBack: [],
        notCounted: [...(adapters.notCounted?.(state) || [])],
        ending,
        buffsTried: false,
        buffsUntried: [],
        orders: { checked: false, choices: 0 },
    };
    if (isIronCow(state)) return { ...result, status: 'ironCow' };
    if (!actionTypes.length) return { ...result, status: wanted.length ? 'skills-not-planned' : 'no-schedule' };

    const owned = { ...adapters, ownedGear: adapters.ownedGear?.(state) || [] };
    const told = { horizonHours, actionTypes, filter, excluded };
    const main = yield* openScene(state, owned, pricings[0], told);
    result.skills = yield* describeSkills(main);
    result.wearFirst = describeWorn(state, main.start);
    for (const { actionType, countsUpgradeCrafts } of result.skills) {
        if (countsUpgradeCrafts) result.notCounted.push({ kind: 'upgradeCrafts', actionType });
    }
    const readable = new Set(result.skills.filter(({ known }) => known).map(({ actionType }) => actionType));
    if (!readable.size) return { ...result, status: 'rates-unpriced' };

    // Worn only by skills whose pay is not known: neither worth it nor not
    const judged = ({ wearers }) =>
        !wearers || wearers.some((type) => readable.has(type) || !actionTypes.includes(type));
    result.notPriced = main.offered.filter(({ cost }) => !cost.known);
    result.notJudged = main.offered.filter((purchase) => purchase.cost.known && !judged(purchase));
    const priced = main.offered.filter((purchase) => purchase.cost.known && judged(purchase));
    const found = yield* bestOrder(main, priced);
    main.order = found.order;
    onProgress?.({ done: 1, of: pricings.length });
    const scenesRead = [main.world.read];
    const calls = () => scenesRead.reduce((sum, read) => sum + read.calls, 0);
    result.orders = { checked: priced.length > 0 && priced.length <= EVERY_ORDER_LIMIT, choices: priced.length };

    result.notPaidBack = yield* unpaidRooms(main, priced);

    const { cuts, unknown } = endingBuffs(state, ending);
    if (!main.order.length) {
        const carry = yield* judge(main, []);
        return {
            ...result,
            ...(result.notPaidBack.length ? { status: 'not-paid-back' } : emptyEnding(main, priced, result.notPriced)),
            days: bandsOf([{ ...carry, start: main.start }], horizonHours),
            shortAt: carry.carry.shortAt,
            rateCalls: calls(),
        };
    }

    // The same plan at every set of prices, and the plan each would have given
    const scenes = [main];
    for (const pricing of pricings.slice(1)) {
        const scene = yield* openScene(state, owned, pricing, told, main.world);
        const own = scene.offered.filter((purchase) => purchase.cost.known && judged(purchase));
        scene.order = (yield* bestOrder(scene, own)).order;
        for (const { id } of main.order) {
            if (scene.byId.get(id)?.cost.known) continue;
            // Another piece beats it here, or it has no price
            const again = scene.world.run(() => owned.reprice?.(main.byId.get(id)));
            if (again?.cost.known) scene.byId.set(id, atPricing(again, pricing, scene.world));
            else scene.byId.delete(id);
        }
        scenes.push(scene);
        if (!scenesRead.includes(scene.world.read)) scenesRead.push(scene.world.read);
        onProgress?.({ done: scenes.length, of: pricings.length });
    }
    if (scenes.some(({ world }) => world.rates.guessedSales)) result.notCounted.push({ kind: 'saleCut' });

    // And each with less or more coming in from elsewhere, which moves when each step can be paid for
    const walks = [...scenes];
    const { low, high, value } = state.otherIncomePerDay || {};
    for (const otherPerDay of new Set([low, high])) {
        if (!Number.isFinite(otherPerDay) || otherPerDay === value) continue;
        walks.push(...scenes.map((scene) => ({ ...scene, world: variantOf(scene.world, { otherPerDay }) })));
    }
    // And every one of those with the running buffs ending when they do
    const lasting = walks.length;
    if (cuts.length) walks.push(...walks.map((walk) => ({ ...walk, world: variantOf(walk.world, { cuts }) })));
    result.buffsTried = cuts.length > 0;
    result.buffsUntried = unknown;
    function* judgeAll() {
        const rows = [];
        for (const walk of walks) {
            const order = main.order.map(({ id }) => walk.byId.get(id) ?? null);
            rows.push({ ...(yield* judge(walk, order)), start: walk.start });
        }
        return rows;
    }
    let verdicts = yield* judgeAll();
    const surest = yield* surestFirst(walks, main.order, verdicts);
    if (surest !== main.order && surest.some((row, i) => row !== main.order[i])) {
        main.order = surest;
        verdicts = yield* judgeAll();
    }

    const gains = verdicts.map(({ plan, stay }) => plan.netWorth - stay.netWorth);
    const sellable = range(verdicts.map(({ plan, stay }) => plan.sellable - stay.sellable));
    const ahead = sellable.low > 0;
    // Without a buff whose effect cannot be worked out it may be worth nothing, and no walk says so
    const clear = ahead && !unknown.length;
    const days = bandsOf(verdicts, horizonHours);
    const gain = {
        netWorth: range(gains),
        sellable,
        // Rooms count at cost in net worth, so a plan can add to that and never have the coins back
        clear,
        bandsOverlap: days.at(-1).plan.low <= days.at(-1).carry.high,
    };

    const steps = main.order.map((purchase, i) => {
        const rows = verdicts.map((verdict) => verdict.steps[i]);
        const reached = rows.every(Boolean);
        const of = (name) => range(rows.map((row) => (row ? row[name] : null)));
        const known = rows.filter(Boolean).map(({ at }) => at / 24);
        const worth = of('worth');
        const back = of('sellable');
        const paysBack = back.low > 0;
        const doubts = [];
        const [now, faded] = [rows.slice(0, lasting), rows.slice(lasting)];
        const unpriced = scenes.some(({ byId }) => !byId.has(purchase.id));
        // In coins and gear: a room still adds to net worth where it brings back less than it costs
        if (now.some((row) => row && !(row.sellable > 0))) doubts.push('crosses-zero');
        if (unpriced) doubts.push('not-priced');
        else if (!now.every(Boolean)) doubts.push('not-reached');
        // What only the end of a buff speaks against
        const pays = (row) => row?.worth > 0 && row.sellable > 0;
        if (faded.some((row, k) => pays(now[k]) && !pays(row))) doubts.push('buffs');
        if (unknown.length) doubts.push('buff-unknown');
        const { sold, kept, used } = rows[0];
        return {
            id: purchase.id,
            purchase,
            group: 'later',
            netCost: of('netCost'),
            day: { low: Math.min(...known), mid: known[0], high: reached ? Math.max(...known) : null },
            worth,
            sellable: back,
            paysBack,
            doubts,
            resaleUnknown: purchase.kind === 'gear' && rows.some((row) => row?.resale === null),
            thin: purchase.cost.lines.some((line) => line.thin === true),
            sold,
            kept,
            used,
        };
    });

    // The first step that nothing speaks against, wherever it stands: a close call ahead of it does not hide it
    let next = null;
    let firstAlone = true;
    for (const step of clear ? steps : []) {
        if (step.doubts.length || !step.paysBack) continue;
        // The player may buy it and nothing after it
        const alone = yield* paysAlone(walks, step.id);
        if (step === steps[0]) firstAlone = alone;
        let leads = alone;
        for (const scene of scenes) leads &&= yield* comesFirst(scene, step.id);
        if (!leads) continue;
        next = step;
        break;
    }
    let nextHeld = null;
    if (next) next.group = 'next';
    else if (!ahead) nextHeld = 'no-clear-gain';
    else if (!clear) nextHeld = 'buff-unknown';
    else if (steps[0].doubts.length) nextHeld = 'close-call';
    else if (!steps[0].paysBack) nextHeld = 'not-paid-back';
    else nextHeld = firstAlone ? 'prices-disagree' : 'not-alone';
    const lead = main.order.filter(({ id }) => id === next?.id);
    // Only what gains in every walk, and still does when nothing that may lose is bought before it
    const pays = new Set(steps.filter(({ paysBack }) => paysBack).map(({ id }) => id));
    const sure = yield* aheadOfClose(walks, main.order, verdicts, lead, pays);
    const late = main.order.filter((row) => !lead.includes(row) && !sure.includes(row));
    const free = yield* anyOrder(main, [...lead, ...sure, ...late], lead.length, sure);
    for (const row of sure) {
        const step = steps.find(({ id }) => id === row.id);
        if (free.includes(row)) step.group = 'then';
        else if (clear) step.group = 'inOrder';
    }

    return {
        ...result,
        status: clear ? 'plan' : 'no-clear-gain',
        rule: found.rule,
        skills: yield* describeSkills(main, verdicts[0].run),
        steps,
        nextHeld,
        gain,
        days,
        shortAt: verdicts[0].run.shortAt ?? verdicts[0].carry.shortAt,
        rateCalls: calls(),
    };
}

/**
 * The figures a plan is made from, a piece at a time: what every action of its skills makes at each set of prices, and
 * what each purchase costs and brings back.
 * @returns {Generator<undefined, string>} Compared for equality only
 */
function* figuresOf(state, adapters, { horizonHours, pricings, excluded }) {
    const parts = [adapters.account?.() ?? null];
    const types = scheduled(state).filter((actionType) => adapters.plans?.(actionType) ?? true);
    for (const pricing of pricings) {
        const world = { adapters, run: pricing.run ?? ((fn) => fn()), saleCut: pricing.saleCut || 0 };
        const sharedPrices = {};
        for (const actionType of types) {
            const skillHrid = skillOf(actionType);
            const held = state.skills[skillHrid];
            // The highest level there is as well, where every action can start
            for (const level of new Set([held?.level ?? 1, Math.max(1, adapters.levelXp.length - 1)])) {
                const at = { ...state, skills: { ...state.skills, [skillHrid]: { ...held, level } } };
                for (const limitSales of [1, 1 / MADE_LATER]) {
                    const rows = world.run(() => adapters.rates(at, actionType, { sharedPrices, limitSales }));
                    parts.push(rows.map((row) => [row.actionHrid, row.goldPerHour, row.xpPerHour, row.salesPerHour]));
                    yield;
                }
            }
        }
        const offers = world.run(() => adapters.purchases(state, horizonHours, { excluded }));
        yield;
        for (const purchase of offers) {
            const { id, kind, cost, replaces } = atPricing(purchase, pricing, world);
            const resale = kind === 'gear' ? world.run(() => adapters.salePrice(purchase)) : null;
            parts.push([id, cost.known, cost.coins, resale, replaces?.map(({ sellPrice }) => sellPrice)]);
        }
        yield;
    }
    return JSON.stringify(parts);
}

/**
 * The chart, day by day, over every walk given: the change in net worth since now with the plan and carrying on, and
 * `lead`, how far the plan is ahead, each walk against its own carrying on.
 */
function bandsOf(verdicts, hours) {
    const marks = [];
    for (let hour = 0; hour < hours; hour += 24) marks.push(hour);
    marks.push(hours);
    return marks.map((hour) => ({
        day: hour / 24,
        plan: range(verdicts.map(({ run, start }) => netWorthAt(run, start, hour))),
        carry: range(verdicts.map(({ carry, start }) => netWorthAt(carry, start, hour))),
        lead: range(
            verdicts.map(({ run, carry, start }) => netWorthAt(run, start, hour) - netWorthAt(carry, start, hour))
        ),
    }));
}

/**
 * What a plan rests on as it stands now, to compare with the `basis` of an earlier plan: the levels and gear of the
 * character, and every price as far as it moves a figure of the plan. A new price file with the same prices, or with
 * others the plan never looks at, gives the same. So does a volume well above what the plan could ever sell.
 * @param {AccountState} state - The one the plan was made from
 * @param {RoadmapAdapters} adapters
 * @param {Object} options - `horizonHours`, `pricings` and `excluded` as {@link planRoadmap} got them
 * @returns {Promise<string>}
 * @throws {Error} With `problem: 'character'` when the live adapters see another character
 */
export async function planBasis(
    state,
    adapters,
    { horizonHours, pricings = [{ id: 'player' }], excluded = new Set() } = {}
) {
    const search = figuresOf(state, adapters, { horizonHours, pricings, excluded });
    for (;;) {
        const { done, value } = search.next();
        if (done) return value;
        await yieldToBrowser();
    }
}

/**
 * Plan the purchases of the next days.
 *
 * Works in slices and lets the page breathe between them. The calculators read live buffs and prices as they go, so a
 * run during which either moved is thrown away. When only prices did, it starts over by itself, once; a new price file
 * that moves nothing the plan rests on ({@link planBasis}) does not count.
 *
 * @param {AccountState} state - With its schedule and other income set; not changed
 * @param {RoadmapAdapters & {
 *   purchases: (state: AccountState, hours: number, options: {excluded: Set<string>}) => Purchase[],
 *   plans?: (actionType: string) => boolean, notCounted?: (state: AccountState) => Array<Object>,
 *   ownedGear?: (state: AccountState) => Array<Object>, reprice?: (purchase: Purchase) => Purchase|null,
 *   stamp?: () => string|null, inputs?: () => string, account?: () => string}} adapters - `stamp`: the live buffs,
 *   looked at after every pause. `inputs`: moves whenever a figure might have, looked at every second and at the end.
 *   `account`: the part of it the state was read from beside its buffs, a change of which no second try helps.
 *   `reprice`: a purchase at the prices in force
 * @param {Object} options
 * @param {number} options.horizonHours
 * @param {Array<{id: string, run?: Function, saleCut?: number, gearPrice?: Function}>} [options.pricings] - The
 *   player's own first: the plan is made there. See {@link livePricings}
 * @param {string|null} [options.stamp] - `ambientKey()` taken in the tick the state was read
 * @param {Set<string>} [options.excluded] - Ids of what the player does not want. What such a piece beat is offered
 * @param {(purchases: Purchase[]) => Purchase[]} [options.filter] - Takes out offers. Too late for `excluded`: what
 *   they beat is gone by then
 * @param {() => boolean} [options.stopped]
 * @param {({done: number, of: number}) => void} [options.onProgress] - After each set of prices, and `done: 0` when it
 *   starts over
 * @param {number} [options.sliceMs]
 * @param {number} [options.lookMs] - Between two looks at `inputs`
 * @returns {Promise<Object>} `status`, and what goes with it:
 *   - 'plan': `steps`, `gain`, `days`, `nextHeld` (what speaks against the first step when nothing is "next", or null)
 *   - 'no-clear-gain': the same, and in some walk the plan ends no better than carrying on, in coins and gear, or a
 *     running buff ends whose effect cannot be worked out (`buffsUntried`, and `nextHeld` 'buff-unknown' when that is all)
 *   - 'not-paid-back': no steps, because no room on offer earns back its price and nothing else is worth buying
 *   - 'nothing-worth-buying', 'nothing-to-buy' (no offers at all), 'purchases-unpriced', 'out-of-reach'
 *     (`outOfReach`: how many wait for coins, how many for a level)
 *   - 'rates-unpriced': no scheduled skill has a known income
 *   - 'ironCow': nothing is planned for a character without a market
 *   - 'no-schedule', 'skills-not-planned' (only skills the roadmap does not plan, named in `notCounted`)
 *   - 'stopped', 'changed' (another character, other buffs, levels or gear, or prices that moved twice): nothing else
 *     is in it
 *
 *   On all but the last two also `basis` (see {@link planBasis}; null without `inputs`), `skills`, `wearFirst` (owned
 *   gear both lines put on first), `notPriced`, `notJudged` (gear only for skills whose income is unknown),
 *   `notPaidBack` (rooms left out: `{id, purchase, price, short}`), `buffsTried` (some walks have buffs ending),
 *   `buffsUntried` (rows of `ending` that no walk could take off),
 *   `notCounted`, `ending` (counted buffs that end on the way), `orders.checked` (every order was walked) and `shortAt`
 *   (the hour a skill at a loss has used up the coins). Amounts are changes since the start. After `shortAt`, `gain`
 *   and `worth` go on counting what the skill at a loss would have lost, and `days` does not
 * @throws {RangeError} For a horizon that is not above 0
 */
export async function planRoadmap(
    state,
    adapters,
    {
        horizonHours,
        pricings = [{ id: 'player' }],
        stamp = adapters.stamp?.() ?? null,
        filter = (purchases) => purchases,
        excluded = new Set(),
        stopped = () => false,
        onProgress,
        sliceMs = SLICE_MS,
        lookMs = LOOK_MS,
    }
) {
    if (!(horizonHours > 0)) throw new RangeError(`[Roadmap] Cannot plan ${horizonHours} hours`);
    const buffsMoved = () => Boolean(adapters.stamp) && adapters.stamp() !== stamp;
    const account = adapters.account?.();
    const accountMoved = () => Boolean(adapters.account) && adapters.account() !== account;
    if (buffsMoved()) return { status: 'changed' };
    const endedBy = () => {
        if (stopped()) return 'stopped';
        return buffsMoved() ? 'changed' : null;
    };
    try {
        const basisNow = () => planBasis(state, adapters, { horizonHours, pricings, excluded });
        let inputs = adapters.inputs?.();
        let basis = adapters.inputs ? await basisNow() : null;
        for (let again = false; ; again = true) {
            const search = compute(state, adapters, { horizonHours, pricings, filter, excluded, onProgress });
            let looked = performance.now();
            for (;;) {
                const until = performance.now() + sliceMs;
                let step = search.next();
                while (!step.done && performance.now() < until) step = search.next();
                if (!step.done) await yieldToBrowser();
                let ended = endedBy();
                if (ended) return { status: ended };
                if (!step.done && performance.now() - looked < lookMs) continue;
                looked = performance.now();
                let restart = false;
                for (let tries = 0; adapters.inputs && adapters.inputs() !== inputs; tries++) {
                    if (accountMoved() || tries === STEADY_TRIES) return { status: 'changed' };
                    inputs = adapters.inputs();
                    const now = await basisNow();
                    ended = endedBy();
                    if (ended) return { status: ended };
                    if (now === basis) continue;
                    // The state still holds, so once it can be planned again. Not twice: prices that move this often
                    // would keep it going for as long as they do
                    if (again) return { status: 'changed' };
                    basis = now;
                    restart = true;
                }
                if (restart) {
                    onProgress?.({ done: 0, of: pricings.length });
                    break;
                }
                if (step.done) return accountMoved() ? { status: 'changed' } : { ...step.value, basis };
            }
        }
    } catch (error) {
        // The adapter refuses a state that is no longer the character being played
        if (error?.problem === 'character') return { status: 'changed' };
        throw error;
    }
}

// --- The live game -------------------------------------------------------------------------------------------------

const slotOf = (detail) => detail?.equipmentDetail?.type?.replace('/equipment_types/', '/item_locations/') ?? null;

/**
 * What a buyer pays for one piece now, before tax: the bid, also for a player whose pricing mode sells at the ask.
 * Null without a bid, for an estimate and for what cannot be traded.
 */
function salePrice({ itemHrid, enhancementLevel = 0 }) {
    if (dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.isTradable !== true) return null;
    const sell = withProfitPricingMode('conservative', () =>
        resolveItemPrice(itemHrid, { context: 'profit', side: 'sell', enhancementLevel })
    );
    if (sell.missing || sell.partial || sell.production || sell.estimated) return null;
    return typeof sell.price === 'number' ? sell.price : null;
}

/** Everything owned that a planned skill gets something from. Belts stay as they are: the state refuses them */
function ownedGear(state) {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
    const types = scheduled(state).filter(plannedSkillOf);
    const rows = [];
    for (const { itemHrid, enhancementLevel } of state.items) {
        const detail = getItemDetailResolved(itemDetailMap, itemHrid);
        const slot = slotOf(detail);
        if (!slot || slot === BELT_LOCATION) continue;
        const actionTypes = types.filter((type) =>
            slot.endsWith('_tool')
                ? slot === `/item_locations/${plannedSkillOf(type)}_tool`
                : helpsSkill(itemHrid, plannedSkillOf(type))
        );
        if (!actionTypes.length) continue;
        const requires = (detail.equipmentDetail.levelRequirements || []).filter(({ skillHrid }) => skillHrid);
        rows.push({ itemHrid, enhancementLevel, slot, requires, actionTypes });
    }
    return rows;
}

/** A gear purchase at the prices in force, for one the offers of these prices leave out */
function reprice(purchase) {
    if (purchase.kind !== 'gear') return null;
    return {
        ...purchase,
        cost: gearCost(purchase),
        replaces: purchase.replaces.map((row) => ({ ...row, sellPrice: salePrice(row) })),
    };
}

/** The levels and the gear and drinks of each skill, which the state was read from and a new price leaves alone */
const accountInputs = () =>
    JSON.stringify([
        (dataManager.getSkills() || []).map(({ skillHrid, level }) => [skillHrid, level]),
        PLANNED_SKILLS.map((name) => {
            const { equipment, drinks } = resolveActionContext(`/action_types/${name}`) || {};
            const worn = [...(equipment || [])].map(([slot, piece]) => [
                slot,
                piece?.itemHrid,
                piece?.enhancementLevel || 0,
            ]);
            return [worn, (drinks || []).map((drink) => drink?.itemHrid), talismanBonusesOf(equipment)];
        }),
    ]);

/**
 * The adapters on the character being played: the skilling side of the account, priced by the live calculators.
 * @returns {Object} See {@link planRoadmap}
 */
export const liveAdapters = () => ({
    rates: (state, actionType, options) => skillingRates(state, actionType, { limitSales: true, ...options }),
    rateTable: (state, actionType, options) => skillingRateTable(state, actionType, { limitSales: true, ...options }),
    purchases: skillingPurchases,
    notCounted: (state) => skillingNotCounted(state),
    plans: (actionType) => plannedSkillOf(actionType) !== null,
    levelXp: dataManager.getInitClientData()?.levelExperienceTable || [],
    salePrice,
    ownedGear,
    reprice,
    stamp: ambientKey,
    inputs: pricingInputs,
    account: accountInputs,
});

/**
 * The three sets of prices a plan is walked at: the player's own; buying at the ask and selling at the bid; and the
 * player's own with every sale 15% lower and gear at the dearer of its price and what it has really sold for.
 */
export const livePricings = () => [
    { id: 'player' },
    { id: 'instant', run: (fn) => withProfitPricingMode('conservative', fn) },
    {
        id: 'worse',
        saleCut: SALE_CUT,
        gearPrice: ({ itemHrid, enhancementLevel = 0, unitPrice, side }) =>
            side === 'shop'
                ? unitPrice
                : Math.max(unitPrice, marketAPI.getTradedAverage(itemHrid, enhancementLevel) ?? 0),
    },
];
