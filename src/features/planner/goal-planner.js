/**
 * Goal Planner engine
 *
 * You say where you want to end up; this says what to do first.
 *
 * Every number here already exists somewhere in Toolasha — the enhancement
 * Markov chain, the buy-vs-craft comparison, the profit-per-hour calculators,
 * the house upgrade costs. What none of them can answer on their own is the
 * ordinary question a player actually has: *"I want Sinister Cape +10 — what
 * does that cost me, and in what order?"* Answering it means putting four
 * calculators end to end and admitting that the third one's bill has to be paid
 * out of the first one's income.
 *
 * ## Why this module is pure
 *
 * Nothing here reads the game, the market or the DOM. Everything arrives in a
 * context object — levels, coins, prices, and a handful of provider functions
 * that wrap the real calculators (see `goal-planner-context.js`). That split is
 * not tidiness: the interesting behaviour is *the choice between two costed
 * options*, and a choice is only testable when the fixture can put its thumb on
 * the scale. "Buying the base is cheaper than crafting it" and "crafting it is
 * cheaper" are the same code down two price fixtures, and there is no way to
 * write the second test against a live market.
 *
 * ## Steps carry their prerequisites
 *
 * A plan is not a list, it is a partial order. Coins have to be earned before
 * they are spent, and a craft that needs Crafting 70 has to wait for Crafting
 * 70. Each step names the steps it waits on and {@link orderSteps} flattens
 * that into the sequence to read top to bottom, so the ordering rule lives in
 * one place rather than in four `push()` calls that happen to be in the right
 * order today.
 *
 * ## Satisfied steps are marked, not dropped
 *
 * A plan re-costed against a character who has since bought the base item
 * should show the acquisition step struck through, not silently one step
 * shorter. The struck-through step is the evidence the plan is the same plan.
 *
 * ## A rate is only a rate while its inputs last
 *
 * The single largest source of nonsense a planner can produce is treating a
 * one-shot margin as an hourly income. Decomposing a Sundering Crossbow ★ you
 * happen to own might net 850M in seven seconds; extrapolated that is 437
 * *billion* an hour, and a funding step that quotes it tells you a 900M goal
 * takes seven seconds. It does — once. You own one crossbow.
 *
 * So every rate may carry a {@link https://en.wikipedia.org/wiki/Working_capital
 * sustainability cap}: `rate.sustainable.gold` is the most gold that method can
 * produce before the thing it consumes runs out. {@link planEarnings} then
 * spends the shortfall down the ranking — take the best rate up to its cap,
 * then the next — so a plan reads "decompose the one crossbow you have, then
 * grind" rather than "decompose crossbows for seven seconds". A rate with no
 * cap (gathering, production, combat: their inputs are gathered or bought at
 * ask) is unbounded and covers whatever is left in one leg.
 *
 * A leg that cannot last {@link RATE_HORIZON_HOURS} is not described as a rate
 * at all, because "per hour" is a claim about an hour. It is described as what
 * it is: a fixed number of units for a fixed number of coins.
 *
 * ## And you only own the crossbow once
 *
 * The cap above is per plan, and a player has several. Two goals planned
 * independently will both decompose the same crossbow, both spend the same coins
 * in hand, and between them promise 1.7B out of an 851M item. Each plan is right
 * and the pair is nonsense.
 *
 * So {@link planGoals} runs the goals through a {@link createResourceLedger
 * ledger}: goals are planned in the order they are shown, each one against what
 * the ones above it have already claimed. The first goal takes the crossbow, the
 * second sees a rate with nothing left and falls through to the next-best method
 * — which is exactly what the sustainability cap already does when a stack runs
 * out, so there is one fallback rule rather than two.
 *
 * A silent re-rank would be worse than the bug, though. "Milk a Cow" appearing
 * where "Decompose Sundering Crossbow ★" was reads as the planner changing its
 * mind. So the step that lost its inputs says who took them:
 * *Sundering Crossbow ★ already spent by 'Cheesesmithing 108'*.
 *
 * ## Two goals on one skill, room or item are one piece of work
 *
 * Cheesesmithing 90 and Cheesesmithing 100 both start from the level held now, so the second contains the
 * first. Each plan still says what its goal needs by itself; the ledger claims the work once, at the
 * furthest goal's figure (see {@link trackOf}), and the later goal's step says what it shares.
 */

import { formatKMB, timeReadable } from '../../utils/formatters.js';
import { calculateMultiLevelProgress } from '../../utils/experience-calculator.js';
import { canStartAction } from '../../utils/efficiency.js';
import {
    ENHANCEMENT_SOLVER_MAX_LEVEL,
    gameMaximumsLoaded,
    maxHouseRoomLevel,
    maxLevel,
} from '../../utils/game-maximums.js';

/** The goal kinds this version plans, and what to call them */
export const GOAL_TYPES = {
    gold: 'Gold target',
    equipment: 'Equipment target',
    skill: 'Skill level target',
    house: 'House room target',
};

/**
 * How long a method has to last before "per hour" is a fair way to say it.
 *
 * Quoting X/hr for something whose inputs are gone in seven seconds is the bug
 * this number exists to prevent. Under an hour a leg is described as the fixed
 * thing it is — so many units, so many coins, once.
 */
export const RATE_HORIZON_HOURS = 1;

/** How many legs a step's own sentence names before it says "then more" */
const LEGS_IN_SENTENCE = 2;

let idCounter = 0;

/**
 * A finite number, or a fallback.
 * @param {*} value - Anything
 * @param {number} [fallback] - Returned when `value` is not a usable number
 * @returns {number} A finite number
 */
function num(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Clamp to a range, defaulting when the value is unusable.
 * @param {*} value - Anything
 * @param {number} min - Lower bound
 * @param {number} max - Upper bound
 * @param {number} fallback - Used when the value is not a number
 * @returns {number} An integer in [min, max]
 */
function clampInt(value, min, max, fallback) {
    const parsed = Math.round(Number(value));
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

/**
 * Call a context provider without letting it take the plan down with it.
 *
 * The providers wrap live calculators that reach the market and the game's own
 * data, and any one of them can be missing an answer. A goal whose enhancement
 * provider throws should lose its enhancement step and say so, not lose the
 * whole plan.
 *
 * @param {Object} context - The planning context
 * @param {string} name - Provider name on the context
 * @param {Array} args - Arguments to pass
 * @param {*} fallback - Returned on absence or failure
 * @returns {*} The provider's answer, or the fallback
 */
function ask(context, name, args = [], fallback = null) {
    const provider = context?.[name];
    if (typeof provider !== 'function') return fallback;
    try {
        const answer = provider(...args);
        return answer === undefined ? fallback : answer;
    } catch (error) {
        console.error(`[GoalPlanner] Context provider ${name} failed:`, error);
        return fallback;
    }
}

/**
 * Coins with a sign, as a step description says them.
 * @param {number} value - Coins
 * @returns {string} e.g. "12.5M"
 */
function coins(value) {
    return formatKMB(Math.round(num(value))) ?? '0';
}

/**
 * Build a plan step.
 * @param {Object} spec - Step fields; see the module doc for the shape
 * @returns {Object} A step
 */
function makeStep(spec) {
    return {
        id: spec.id,
        kind: spec.kind,
        description: spec.description,
        goldDelta: num(spec.goldDelta),
        costKnown: spec.costKnown !== false,
        timeHours: spec.timeHours === null ? null : num(spec.timeHours),
        prerequisites: Array.isArray(spec.prerequisites) ? [...spec.prerequisites] : [],
        details: spec.details || {},
        done: Boolean(spec.done),
        progress: spec.progress || null,
    };
}

/**
 * Flatten a step graph into the order to do it in.
 *
 * Kahn's algorithm, kept stable on insertion order so two steps that do not
 * depend on each other stay in the order the planner emitted them — a plan that
 * reshuffles its own middle between two identical refreshes reads as broken
 * even when it is correct. Prerequisites naming a step that is not in the list
 * are ignored rather than treated as unsatisfiable; a cycle (which the planners
 * cannot currently produce) degrades to insertion order rather than dropping
 * steps on the floor.
 *
 * @param {Array<Object>} steps - Steps in emission order
 * @returns {Array<Object>} The same steps, in dependency order
 */
export function orderSteps(steps) {
    const list = Array.isArray(steps) ? steps.filter(Boolean) : [];
    const byId = new Map(list.map((step) => [step.id, step]));

    const remaining = new Map();
    for (const step of list) {
        remaining.set(
            step.id,
            step.prerequisites.filter((id) => byId.has(id) && id !== step.id)
        );
    }

    const ordered = [];
    const placed = new Set();

    let progressed = true;
    while (progressed && placed.size < list.length) {
        progressed = false;
        for (const step of list) {
            if (placed.has(step.id)) continue;
            if (remaining.get(step.id).some((id) => !placed.has(id))) continue;
            ordered.push(step);
            placed.add(step.id);
            progressed = true;
        }
    }

    // A cycle would leave steps unplaced; keep them rather than lose them
    for (const step of list) {
        if (!placed.has(step.id)) ordered.push(step);
    }

    return ordered;
}

/**
 * What the outstanding part of a plan costs.
 *
 * Steps already satisfied are excluded from the totals but kept in the plan:
 * the point of a total is what is left to do, and the point of a struck-through
 * step is that it used to be part of it.
 *
 * @param {Array<Object>} steps - The plan's steps
 * @returns {Object} `{goldEarn, goldSpend, netGold, timeHours, timeKnown, stepsDone, stepCount}`
 */
export function summarize(steps) {
    const list = Array.isArray(steps) ? steps : [];
    let goldEarn = 0;
    let goldSpend = 0;
    let timeHours = 0;
    let timeKnown = true;
    let costFloor = false;
    let costKnown = true;
    let stepsDone = 0;

    for (const step of list) {
        if (step.done) {
            stepsDone += 1;
            continue;
        }
        if (step.goldDelta > 0) goldEarn += step.goldDelta;
        else goldSpend += -step.goldDelta;
        if (step.costKnown === false) costKnown = false;
        // A spend with a material at vendor price is a floor, so the net is an upper bound
        if (!step.done && step.details?.vendorPriced) costFloor = true;
        if (step.timeHours === null) timeKnown = false;
        else timeHours += step.timeHours;
    }

    return {
        goldEarn,
        goldSpend,
        netGold: goldEarn - goldSpend,
        timeHours,
        timeKnown,
        costKnown,
        costFloor,
        stepsDone,
        stepCount: list.length,
    };
}

/**
 * Turn whatever was stored or typed into a goal the planners can read.
 *
 * Returns null rather than a half-built goal: a stored goal whose item no
 * longer exists should disappear from the list, not plan itself into a step
 * costing NaN coins.
 *
 * @param {Object} raw - A goal from storage or the creation form
 * @returns {Object|null} A normalised goal, or null when it cannot be one
 */
export function normalizeGoal(raw, { keepUnloaded = false } = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const type = raw.type;
    if (!GOAL_TYPES[type]) return null;

    // A goal read back from storage is not clamped to a fallback cap before the game's tables exist: the
    // fallback is today's cap, and cutting a saved level to it would lose a value a raised cap allows
    const cap = (read) => (keepUnloaded && !gameMaximumsLoaded() ? Infinity : read());

    idCounter += 1;
    const base = {
        id: typeof raw.id === 'string' && raw.id ? raw.id : `goal-${type}-${Date.now()}-${idCounter}`,
        type,
        createdAt: num(raw.createdAt, Date.now()),
    };

    switch (type) {
        case 'gold': {
            const amount = Math.max(0, num(raw.amount));
            return amount > 0 ? { ...base, amount } : null;
        }
        case 'equipment': {
            if (typeof raw.itemHrid !== 'string' || !raw.itemHrid) return null;
            return {
                ...base,
                itemHrid: raw.itemHrid,
                enhancementLevel: clampInt(
                    raw.enhancementLevel,
                    0,
                    cap(() => ENHANCEMENT_SOLVER_MAX_LEVEL),
                    0
                ),
            };
        }
        case 'skill': {
            if (typeof raw.skillHrid !== 'string' || !raw.skillHrid) return null;
            const targetLevel = clampInt(raw.targetLevel, 1, cap(maxLevel), 0);
            return targetLevel > 0 ? { ...base, skillHrid: raw.skillHrid, targetLevel } : null;
        }
        case 'house': {
            if (typeof raw.roomHrid !== 'string' || !raw.roomHrid) return null;
            const targetLevel = clampInt(raw.targetLevel, 1, cap(maxHouseRoomLevel), 0);
            return targetLevel > 0 ? { ...base, roomHrid: raw.roomHrid, targetLevel } : null;
        }
        default:
            return null;
    }
}

/**
 * The activity that earns the most, out of what the character can actually do.
 *
 * "Can actually do" now includes having something left to do it with: a rate
 * whose cap has already been spent to zero — no crossbows left to decompose —
 * is not an option, and offering it as the top of the ranking is the whole bug.
 *
 * @param {Object} context - The planning context
 * @returns {{rates: Array<Object>, best: Object|null}} All rates and the winner
 */
function goldRates(context, holds = null) {
    const rates = (ask(context, 'goldRates', [], []) || []).map((rate) => keepHeldStock(rate, context, holds));
    const usable = rates.filter((rate) => rate && num(rate.goldPerHour) > 0 && sustainableGold(rate) > 0);
    usable.sort((a, b) => num(b.goldPerHour) - num(a.goldPerHour));
    return { rates: usable, best: usable[0] || null };
}

/** How many of the ranked rates an earning or training step lists beside the one it uses */
const ALTERNATIVES_LISTED = 5;

/**
 * Tell the context how far down the ranking an earning step read, so it knows which rates had to be exact.
 *
 * A step reads its legs, the alternatives it lists and any blocked method that pays at least the best one, so
 * nothing paying less than the lowest of those can change what it says. A shortfall the ranking could not cover
 * read all of it.
 *
 * @param {Object} context - The planning context
 * @param {Array<Object>} rates - The ranked rates the step chose from
 * @param {{legs: Array<Object>, covered: boolean}} earning - From {@link planEarnings}
 * @param {boolean} needsCover - Whether the step has a shortfall to cover
 */
function noteRatesRead(context, rates, earning, needsCover) {
    const listed = rates.slice(0, ALTERNATIVES_LISTED);
    const whole = listed.length < ALTERNATIVES_LISTED || (needsCover && !earning.covered);
    const read = [...listed, ...earning.legs.map((leg) => leg.rate)].map((rate) => num(rate.goldPerHour));
    ask(context, 'noteRatesRead', [whole ? 0 : Math.min(...read)]);
}

/**
 * Whether a rate's ceiling is a stack in the bag (alchemy eats the item it is run on).
 * @param {Object} rate - A gold rate
 * @returns {boolean} True when its cap counts held copies of `rate.itemHrid`
 */
function eatsHeldStock(rate) {
    return Boolean(
        rate?.itemHrid &&
        rate.sustainable?.source === 'inventory' &&
        num(rate.sustainable?.goldPerUnit) > 0 &&
        Number.isFinite(sustainableGold(rate))
    );
}

/**
 * A rate that eats held stock, held to the copies nothing else is counting on.
 *
 * The alchemy ranking caps a rate by the whole bag. A house goal that counts 500 held logs as its materials,
 * or a goal above that holds them, cannot also transmute those logs for coins: each copy is either kept or
 * sold. So the cap is cut to what this goal may plan against (`owned`, which is the bag less the other goals'
 * claims and what their legs already ate) less what this goal itself counts as held.
 *
 * @param {Object} rate - A gold rate
 * @param {Object} context - The planning context
 * @param {{goalId?: string|null, use?: Map<string, number>}|null} holds - The goal asking, and the held
 *   copies it already counts on, by item
 * @returns {Object} The rate, or a copy with a smaller cap
 */
function keepHeldStock(rate, context, holds) {
    if (!eatsHeldStock(rate) || typeof context?.owned !== 'function') return rate;
    const free = num(ask(context, 'owned', [rate.itemHrid, holds?.goalId ?? null], Infinity), Infinity);
    const ownUse = num(holds?.use?.get(rate.itemHrid));
    const goldPerUnit = num(rate.sustainable.goldPerUnit);
    const units = Math.max(0, free - ownUse);
    if (!Number.isFinite(units)) return rate;
    const gold = units * goldPerUnit;
    const cap = sustainableGold(rate);
    if (!(gold < cap)) {
        // The copies this goal may sell, whatever the market lets one method realize of them: two methods on
        // the same item share this one stack (see planEarnings)
        return { ...rate, sustainable: { ...rate.sustainable, free: units } };
    }
    return {
        ...rate,
        sustainable: {
            ...rate.sustainable,
            gold,
            units,
            free: units,
            // The ceiling before the held copies came off, for the ledger's record of the whole stack
            beforeHeld: num(rate.sustainable.beforeHeld, cap),
        },
    };
}

/**
 * The most gold a method can produce before what it consumes runs out.
 *
 * A rate that says nothing about its inputs is unbounded, which is the right
 * default: gathering consumes nothing, and production and combat buy their
 * inputs at ask inside the same margin they report. Only a method that eats
 * something you own — alchemy eats the item itself — has a ceiling.
 *
 * @param {Object} rate - A gold rate
 * @returns {number} Coins, or `Infinity` when nothing limits it
 */
export function sustainableGold(rate) {
    const cap = rate?.sustainable;
    if (!cap || cap.unbounded) return Number.POSITIVE_INFINITY;
    // An absent ceiling is unbounded, not zero: Number(null) is 0, and a cap of
    // 0 removes the rate from the ranking entirely — the opposite of "nothing
    // limits it". A *measured* 0 (an empty stack) still comes through as 0.
    if (cap.gold === null || cap.gold === undefined) return Number.POSITIVE_INFINITY;
    const gold = Number(cap.gold);
    return Number.isFinite(gold) ? Math.max(0, gold) : Number.POSITIVE_INFINITY;
}

/**
 * A key that means "the same method" across two goals' plans.
 *
 * Rates arrive from four providers and none of them carries an id. What makes
 * two rates the same *resource* is the action and the item it eats — alchemy
 * quotes many rates against one action hrid, so the item has to be in the key —
 * and the label is a last resort for anything that has neither.
 *
 * @param {Object} rate - A gold rate
 * @returns {string} A key, stable for as long as the rate is
 */
function rateKey(rate) {
    if (!rate) return '';
    return [rate.kind || '', rate.actionHrid || '', rate.itemHrid || '', rate.label || ''].join('|');
}

/**
 * What one method has left, once the goals above have taken their share.
 *
 * The ledger is deliberately not clever. It allocates greedily down the goal
 * list — the order the goals are displayed in, which is the order the player put
 * them in — and each goal simply plans against the remainder. There is no
 * attempt to find the allocation that minimises total time across goals: that is
 * a different and much larger question, and an answer nobody can check by
 * reading it is worse here than an answer that is obviously "the top goal wins".
 *
 * Two resources are contested:
 *
 * - **windfall inputs** — a rate with a finite `sustainable.gold` eats something
 *   out of the bag, and there is only one bagful;
 * - **coins in hand** — a plan that spends 30M of your 50M leaves 20M, not 50M,
 *   for the plan below it. A *gold* goal claims what it is holding towards its
 *   target for the same reason: you cannot both keep 500M and spend it.
 *
 * @param {number} startingGold - Coins in hand before any goal has claimed any
 * @returns {{view: Function, record: Function}} A ledger
 */
export function createResourceLedger(startingGold = 0) {
    /**
     * What the goals so far need, one entry per piece of work: a goal's own work, or a skill, room or item that
     * several goals climb, held once at the furthest goal's figure. See {@link planParts} for the fields.
     * `alloc` is the coins in hand it was given.
     * @type {Array<Object>}
     */
    const entries = [];
    /** @type {Map<string, number>} rate key → its whole ceiling, as the first goal to reach it saw it */
    const wholeCaps = new Map();

    /**
     * The claims a goal plans against: every entry but the one for the work it does itself.
     * @param {string|null} track - The goal's own track
     * @returns {Object} The claims, summed
     */
    function claimsWithout(track) {
        const others = entries.filter((entry) => !track || entry.track !== track);
        /** @type {Map<string, Object>} rate key → what has been taken from it, and by whom */
        const rates = new Map();
        /** @type {Map<string, {count: number, goals: Array<string>}>} held stock earlier goals need, by item */
        const stock = new Map();
        const spent = new Map();
        const worn = new Map();
        const unknownCostGoals = [];
        const add = (map, key, count) => map.set(key, num(map.get(key)) + count);

        for (const entry of others) {
            for (const line of entry.lines) {
                const claim = stock.get(line.itemHrid) || { count: 0, goals: [] };
                claim.count += line.count;
                if (!claim.goals.includes(entry.title)) claim.goals.push(entry.title);
                stock.set(line.itemHrid, claim);
            }
            for (const [itemHrid, count] of entry.spent) add(spent, itemHrid, count);
            for (const [itemHrid, count] of entry.worn) add(worn, itemHrid, count);
            for (const { rate, gold } of entry.legs) {
                const key = rateKey(rate);
                const claim = rates.get(key) || {
                    cap: num(wholeCaps.get(key)),
                    label: rate.sustainable?.unitLabel || rate.itemName || rate.label || 'that method',
                    goldPerHour: num(rate.goldPerHour),
                    claimed: 0,
                    goals: [],
                };
                claim.claimed += num(gold);
                if (!claim.goals.includes(entry.title)) claim.goals.push(entry.title);
                rates.set(key, claim);
            }
            if (entry.unknown && !unknownCostGoals.includes(entry.title)) unknownCostGoals.push(entry.title);
        }
        const gold = others.filter((entry) => entry.alloc > 0);
        return {
            rates,
            stock,
            spent,
            worn,
            unknownCostGoals,
            goldClaims: gold.map(({ title, alloc }) => ({ title, gold: alloc })),
            goldClaimed: gold.reduce((sum, { alloc }) => sum + alloc, 0),
        };
    }

    /**
     * The same rate, with what earlier goals took already gone from its ceiling.
     * @param {Object} rate - A gold rate
     * @param {Map<string, Object>} claims - From {@link claimsWithout}
     * @returns {Object} The rate, or a copy of it with a smaller cap
     */
    function afterClaims(rate, claims) {
        const cap = sustainableGold(rate);
        // Nothing limits it, so nothing can be taken from it
        if (!Number.isFinite(cap)) return rate;

        const claim = claims.get(rateKey(rate));
        if (!claim || !(claim.claimed > 0)) return rate;

        const remaining = Math.max(0, cap - claim.claimed);
        const goldPerUnit = num(rate.sustainable?.goldPerUnit);
        return {
            ...rate,
            sustainable: {
                ...rate.sustainable,
                gold: remaining,
                ...(goldPerUnit > 0 ? { units: remaining / goldPerUnit } : {}),
            },
        };
    }

    return {
        /**
         * The context the next goal plans against.
         *
         * The decorated rate list is built once per goal rather than once per
         * call: `goldRates` is asked twice or three times inside one plan, and
         * re-deriving it each time would turn the ledger into a cost that scales
         * with how many providers happen to ask.
         *
         * @param {Object} context - The planning context
         * @param {Object} [asking] - The goal asking
         * @param {string|null} [asking.track] - The work it does ({@link goalTrack}): an earlier goal's claim for the
         *   same work is this goal's own
         * @param {Array<string>} [asking.sharers] - Ids of the other goals on that track, whose stored reservations
         *   are for this goal's work too
         * @param {number} [asking.sharedGold] - Coins from {@link sharedTraining}, already set aside for training
         *   this goal needs as well
         * @returns {Object} A context with the remainder in it
         */
        view(context, { track = null, sharers = [], sharedGold = 0 } = {}) {
            const {
                rates: claims,
                stock,
                spent,
                worn,
                unknownCostGoals,
                goldClaims,
                goldClaimed,
            } = claimsWithout(track);
            const gold = Math.max(0, startingGold - goldClaimed) + sharedGold;
            let decorated = null;
            let unaffordable = [];

            /**
             * The rates this goal can both reach and *afford to start*.
             *
             * A method whose inputs have to be bought is not available to
             * somebody who cannot buy them, however well it pays. The planner
             * recommended one — the failure being fixed here is a recommendation
             * the player literally cannot act on — so a rate whose cost to run
             * once exceeds the coins left after the goals above have claimed
             * theirs is not offered, and says why rather than vanishing.
             *
             * One action's worth, not an hour's: the question is whether you can
             * start, and a method you can start you can compound into.
             * @returns {void}
             */
            function build() {
                const available = gold;
                const affordable = [];
                unaffordable = [];

                for (const rate of ask(context, 'goldRates', [], []) || []) {
                    const claimed = afterClaims(rate, claims);
                    const upfront = num(claimed.upfrontCost);
                    if (upfront > available) {
                        unaffordable.push({
                            label: claimed.label || 'that method',
                            goldPerHour: num(claimed.goldPerHour),
                            upfront,
                            available,
                        });
                        continue;
                    }
                    affordable.push(claimed);
                }
                decorated = affordable;
            }

            // With the reservation ledger on, `owned` already takes every other goal's stored claim off the
            // bag; the claims below are the same stock, so they apply only while it is off
            const claimsApply = () => !ask(context, 'reservationsOn', [], false);

            return {
                ...context,
                // What the goals above have taken of the bag comes off what this one may plan against, in the
                // order the goals are listed: the first goal to need a held item has it
                owned: (itemHrid, goalId) => {
                    const free = num(ask(context, 'owned', [itemHrid, goalId, sharers], 0));
                    const taken = claimsApply() ? num(stock.get(itemHrid)?.count) : 0;
                    return Math.max(0, free - taken - num(spent.get(itemHrid)));
                },
                // Worn +0 copies no goal above has already counted as its base
                wornFree: (itemHrid) =>
                    Math.max(0, num(ask(context, 'wornCount', [itemHrid, 0], 0)) - num(worn.get(itemHrid))),
                reservationNote: (short, itemHrid, goalId) => {
                    const own = ask(context, 'reservationNote', [short, itemHrid, goalId, sharers], '');
                    const claim = claimsApply() ? stock.get(itemHrid) : null;
                    if (!claim || !(claim.count > 0)) return own;
                    const who = claim.goals.map((title) => `"${title}"`).join(' and ');
                    const earlier = `${Math.max(0, Math.floor(num(short))).toLocaleString()} short — held for ${who} above`;
                    return own ? `${own}; ${earlier}` : earlier;
                },
                gold,
                goldRates: () => {
                    if (!decorated) build();
                    return decorated;
                },
                capitalBlocks: () => {
                    if (!decorated) build();
                    return unaffordable.map((entry) => ({ ...entry }));
                },
                // What the planner needs to say *why* a rate it would have used is
                // not on offer. Read only by the steps that do the earning.
                rateClaims: () =>
                    [...claims.values()].map((claim) => ({
                        label: claim.label,
                        goldPerHour: claim.goldPerHour,
                        claimed: claim.claimed,
                        remaining: Math.max(0, claim.cap - claim.claimed),
                        goals: [...claim.goals],
                    })),
                goldClaims: () => goldClaims.map((claim) => ({ ...claim })),
                // Names of earlier goals whose coin spend could not be fully priced.
                // A non-empty list means the "gold" above is an upper bound: it is
                // what is left after everything *known* was reserved, not after
                // everything actually needed.
                fundingUncertainBecause: () => [...unknownCostGoals],
            };
        },

        /**
         * Coins already set aside for training a plan needs too, where that is not the plan's own goal: the craft
         * goal that has to reach Crafting 70 below a Crafting 80 goal.
         *
         * @param {Object} plan - A plan from {@link planGoal}
         * @returns {number} Coins, at most what the training needs in the plan
         */
        sharedTraining(plan) {
            return planParts(plan)
                .filter((part) => part.training)
                .reduce((sum, part) => {
                    const entry = entries.find(({ track }) => track === part.track);
                    const needs = part.steps.reduce((total, step) => total + stepSpend(step), 0);
                    return sum + (entry ? Math.min(needs, entry.alloc) : 0);
                }, 0);
        },

        /**
         * Say, on the steps a plan shares with a goal above it, what is shared and not needed twice.
         * @param {Object} plan - A plan from {@link planGoal}, not recorded yet
         * @returns {void}
         */
        noteShared(plan) {
            for (const part of planParts(plan)) {
                const entry = part.track && entries.find(({ track }) => track === part.track);
                const step = part.steps.filter((open) => !open.done && open.kind !== 'earn').pop();
                // A goal above that is already reached has no work to share
                if (!entry?.steps.some((open) => !open.done) || !step) continue;
                step.details = {
                    ...step.details,
                    ledgerNotes: [...(step.details.ledgerNotes || []), sharedNote(part, entry)],
                };
            }
        },

        /**
         * Take what a finished plan spends out of the pot.
         *
         * Read off the plan rather than returned by the planners, because the
         * legs are already the record of what was consumed and a second channel
         * for the same fact is a second thing to keep in step.
         *
         * @param {Object} plan - A plan from {@link planGoal}
         */
        record(plan) {
            if (!plan) return;

            for (const part of planParts(plan)) {
                for (const { rate } of part.legs) {
                    const key = rateKey(rate);
                    // The whole cap: later goals see a decorated copy, so reading the cap off them would ratchet it
                    // down twice (and the copies the goal held for itself are still in the stack the cap describes)
                    if (!wholeCaps.has(key)) {
                        wholeCaps.set(key, num(rate.sustainable?.beforeHeld, sustainableGold(rate)));
                    }
                }

                const index = part.track ? entries.findIndex(({ track }) => track === part.track) : -1;
                const above = entries[index];
                // A goal above already goes at least as far: this one adds nothing
                if (above && above.level >= part.level) continue;
                if (above) entries.splice(index, 1);
                const free = Math.max(0, startingGold - entries.reduce((sum, entry) => sum + entry.alloc, 0));
                entries.push({
                    ...part,
                    // Training inside another goal's plan carries no legs or stock of its own, so what the goal it
                    // replaces took for the shared part stays taken
                    ...(above && part.training
                        ? { legs: above.legs, lines: above.lines, spent: above.spent, worn: above.worn }
                        : {}),
                    alloc: Math.min(free, part.need),
                });
            }
        },
    };
}

/**
 * The piece of work a goal is: a skill, a house room or an item climbs from where it stands now, so two goals on
 * the same one overlap from the start.
 *
 * Coins have no track: a gold goal holds its coins apart from every other goal's.
 *
 * @param {Object} goal - A normalised goal
 * @param {(itemHrid: string) => string} [liveHrid] - The name the game lists an item under now
 * @returns {string|null} A key, or null when the goal shares its work with none
 */
function goalTrack(goal, liveHrid = (itemHrid) => itemHrid) {
    if (goal?.type === 'skill' && goal.skillHrid) return `skill|${goal.skillHrid}`;
    if (goal?.type === 'house' && goal.roomHrid) return `house|${goal.roomHrid}`;
    if (goal?.type === 'equipment' && goal.itemHrid) return `item|${liveHrid(goal.itemHrid)}`;
    return null;
}

/**
 * A plan split into the pieces of work it is made of: its own goal's, and any training it does on the way.
 *
 * @param {Object} plan - A plan from {@link planGoal}
 * @returns {Array<{track: string|null, training: boolean, level: number, title: string, steps: Array<Object>, need: number,
 *   unknown: boolean, legs: Array<Object>, lines: Array<Object>, spent: Map<string, number>,
 *   worn: Map<string, number>}>} Per piece: how far it goes, its steps, the coins it claims, whether part of its
 *   cost is unpriced, the capped earning legs it uses, the stock it reserves, the held copies it takes out of the
 *   bag where the reservation ledger never hears of it (alchemy, and the +0 copy an equipment goal enhances), and
 *   the worn +0 copy it starts from
 */
function planParts(plan) {
    const goal = plan?.goal;
    const steps = plan?.steps || [];
    // The steps name the item as the game lists it now, which a goal saved under an old hrid does not
    const named = steps.find((step) => step.kind !== 'train' && step.details?.itemHrid)?.details.itemHrid;
    const own = {
        track: goalTrack(goal, (itemHrid) => named || itemHrid),
        training: false,
        level: num(goal?.targetLevel, num(goal?.enhancementLevel)),
        title: plan?.title,
        steps: [],
        // The stock this plan needs is spoken for, as the reservation ledger would hold it: the full requirement,
        // so what it holds towards it is not free to the goals below
        lines: reservationLines(plan),
        legs: [],
        spent: new Map(),
        worn: new Map(),
    };
    const trained = new Map();
    for (const step of steps) {
        const skillHrid = plan.type === 'equipment' && step.kind === 'train' ? step.details?.skillHrid : null;
        if (!skillHrid) {
            own.steps.push(step);
            continue;
        }
        const track = `skill|${skillHrid}`;
        trained.set(track, {
            ...own,
            track,
            training: true,
            level: num(step.details.targetLevel),
            steps: [step],
            // Its own, not the collections spread from `own`: those fill below, and would count once per part
            lines: [],
            legs: [],
            spent: new Map(),
            worn: new Map(),
            need: step.done ? 0 : Math.max(0, -num(step.goldDelta)),
            unknown: !step.done && step.costKnown === false,
        });
    }

    // The +0 copy an equipment goal enhances (or already is) is kept, not free to sell below. A worn copy
    // is used first and is never in the bag alchemy sells from; only a copy from the bag comes off it
    const base = plan?.type === 'equipment' ? steps.find((step) => step.details?.ownedEnhancementLevel === 0) : null;
    if (base?.details.itemHrid)
        (base.details.baseFromBag === false ? own.worn : own.spent).set(base.details.itemHrid, 1);

    for (const step of steps) {
        if (step.done) continue;
        for (const leg of step.details?.legs || []) {
            if (!Number.isFinite(sustainableGold(leg?.rate)) || !(num(leg.gold) > 0)) continue;
            own.legs.push(leg);
            // Copies a leg eats are gone from the bag for every goal below, whatever the reservation
            // ledger says: it never hears about alchemy
            if (!eatsHeldStock(leg.rate)) continue;
            const eaten = num(leg.gold) / num(leg.rate.sustainable.goldPerUnit);
            own.spent.set(leg.rate.itemHrid, num(own.spent.get(leg.rate.itemHrid)) + eaten);
        }
    }

    const training = [...trained.values()];
    // A gold goal holds coins rather than spending them, and holding is
    // just as exclusive: the same 50M cannot be both kept and spent
    own.need =
        plan?.type === 'gold'
            ? num(goal?.amount)
            : Math.max(0, num(plan?.totals?.goldSpend) - training.reduce((sum, part) => sum + part.need, 0));
    // Claimed only where priced, so a goal with an unpriced spend leaves the rest of its real cost unclaimed.
    // Every goal planned after it inherits that gap. A vendor price is a floor, so it leaves the same gap.
    own.unknown =
        Boolean(plan?.totals?.costFloor) ||
        (plan?.totals?.costKnown === false &&
            (!training.some((part) => part.unknown) ||
                own.steps.some((step) => !step.done && step.costKnown === false)));
    return [...training, own];
}

/**
 * How much of a plan's work a goal above it already counts.
 * @param {Object} part - The plan's piece of work, from {@link planParts}
 * @param {Object} entry - The same work as the goals above need it
 * @returns {string} A note for the step
 */
function sharedNote(part, entry) {
    if (part.level <= entry.level) return `All of this is part of '${entry.title}' and is needed only once`;

    const open = entry.steps.filter((step) => !step.done && step.kind !== 'earn');
    const hours = open.reduce((sum, step) => sum + num(step.timeHours), 0);
    const gold = open.reduce((sum, step) => sum + num(step.goldDelta), 0);
    const parts = [];
    if (hours > 0) parts.push(timeReadable(Math.round(hours * 3600)));
    if (Math.round(gold) !== 0 && !entry.unknown)
        parts.push(`${coins(Math.abs(gold))} coins ${gold < 0 ? 'spent' : 'earned'}`);
    return `Includes the work for '${entry.title}'${parts.length ? ` (${parts.join(', ')})` : ''}, which is needed only once`;
}

/**
 * What an earning step should say about the goals above it.
 *
 * Only about methods that would otherwise have won. A crossbow already spent by
 * the goal above is worth a line on a step that is now milking cows; a spent
 * stack that was never going to beat the method actually chosen is noise.
 *
 * @param {Object} context - The planning context, as decorated by the ledger
 * @param {Object|null} best - The rate this step is actually using
 * @returns {Array<string>} Notes, in claim order
 */
function ledgerNotes(context, best) {
    const notes = [];
    const floor = num(best?.goldPerHour);

    for (const claim of ask(context, 'rateClaims', [], []) || []) {
        // `>=` rather than `>`: a stack that is only *partly* spent is still the
        // rate this step is using, and "500M of it left here" is the whole point
        if (!(num(claim.goldPerHour) >= floor)) continue;
        const who = claim.goals.map((title) => `'${title}'`).join(' and ');
        notes.push(
            claim.remaining > 0
                ? `${claim.label} partly spent by ${who} — ${coins(claim.remaining)} of it left here`
                : `${claim.label} already spent by ${who}`
        );
    }

    const committed = (ask(context, 'goldClaims', [], []) || []).filter((claim) => num(claim.gold) > 0);
    if (committed.length) {
        const total = committed.reduce((sum, claim) => sum + num(claim.gold), 0);
        const who = committed.map((claim) => `'${claim.title}'`).join(' and ');
        notes.push(`${coins(total)} of your coins is already committed to ${who}`);
    }

    // Same shape as a spent stack: a cap with a reason. A method you cannot
    // start is the one thing worse than a method that runs out, because the
    // plan reads as though you could begin it today.
    const capital = ask(context, 'noMarket', [], false) === true ? [] : ask(context, 'capitalBlocks', [], []) || [];
    for (const blocked of capital) {
        if (!(num(blocked.goldPerHour) >= floor)) continue;
        notes.push(
            `${blocked.label} needs ~${coins(blocked.upfront)} upfront to start — you have ${coins(blocked.available)}`
        );
    }

    return notes;
}

/**
 * How one leg of an earning plan says itself.
 *
 * Two sentences, and which one is used is the whole point. A method that can be
 * run for {@link RATE_HORIZON_HOURS} is an income and is quoted per hour. One
 * that cannot is a windfall and is quoted as the thing you actually do —
 * "Decompose 1 Sundering Crossbow ★ (+851.2M one-off)" — because there is no
 * hour in which you earn 437.9B, and printing that number is worse than
 * printing nothing.
 *
 * The test is on the *method*, not on this leg: a windfall reads as a windfall
 * whether it is the only leg or the first of three.
 *
 * @param {Object} leg - From {@link planEarnings}
 * @returns {string} A phrase
 */
export function describeLeg(leg) {
    const rate = leg?.rate || {};
    const cap = rate.sustainable || {};

    // A bound the number was already reduced by belongs beside the number. A
    // reader who sees 1.2M/hr for a method they know is worth billions will
    // assume the planner is broken unless it says what it took off.
    const bounds = (rate.limits || []).map((limit) => limit?.note).filter(Boolean);
    const because = bounds.length ? ` — ${bounds.join(', ')}` : '';

    if (leg?.oneOff) {
        const noun = cap.unitLabel || rate.itemName || rate.label || 'unit';
        const units = leg.units > 0 ? `${formatKMB(Math.ceil(leg.units))} ` : '';
        const what = cap.verb ? `${cap.verb} ${units}${noun}` : `${units}${noun}`.trim() || rate.label;
        return `${what} (+${coins(leg.gold)} one-off)${because}`;
    }

    const label = rate.label || 'an unnamed activity';
    const rest = leg?.exhausts ? `, for ${coins(leg.gold)}` : '';
    return `${label} at ${coins(rate.goldPerHour)}/hr${rest}${because}`;
}

/**
 * How a shortfall actually gets earned, best method first, each until it runs dry.
 *
 * Greedy down the ranking, which is right because the legs do not interact:
 * decomposing what you own does not make milking pay less, so taking the
 * highest-paying method first and moving on when it is exhausted is optimal for
 * total time as well as obvious to read.
 *
 * @param {Array<Object>} rates - Gold rates, any order
 * @param {number} amount - Coins to raise
 * @returns {{legs: Array<Object>, gold: number, hours: number|null, covered: boolean}}
 *   The legs in order, what they raise between them, how long that takes, and
 *   whether they cover the amount at all
 */
export function planEarnings(rates, amount) {
    const wanted = Math.max(0, num(amount));
    const usable = (Array.isArray(rates) ? rates : [])
        .filter((rate) => rate && num(rate.goldPerHour) > 0 && sustainableGold(rate) > 0)
        .sort((a, b) => num(b.goldPerHour) - num(a.goldPerHour));

    const legs = [];
    let remaining = wanted;
    let hours = 0;
    /** Held copies the legs so far eat, by item: decomposing a stack leaves none of it to coinify */
    const eaten = new Map();

    for (const rate of usable) {
        if (remaining <= 0) break;

        let cap = sustainableGold(rate);
        const eats = eatsHeldStock(rate);
        if (eats) {
            const perUnit = num(rate.sustainable.goldPerUnit);
            // The copies in the bag this goal may sell (keepHeldStock), not this method's own cap, which the
            // market may have cut below the stack: decomposing 50 of 500 leaves 450 to transmute
            const own = rate.sustainable.units != null ? num(rate.sustainable.units, cap / perUnit) : cap / perUnit;
            const stack = rate.sustainable.free != null ? num(rate.sustainable.free, own) : own;
            cap = Math.min(cap, Math.max(0, stack - num(eaten.get(rate.itemHrid))) * perUnit);
            if (!(cap > 0)) continue;
        }
        const gold = Math.min(remaining, cap);
        const perHour = num(rate.goldPerHour);
        const legHours = perHour > 0 ? gold / perHour : 0;
        const goldPerUnit = num(rate.sustainable?.goldPerUnit);
        const exhausts = Number.isFinite(cap) && gold >= cap;

        // How long the method could be run for if you wanted the whole of it.
        //
        // *This* is what decides whether "per hour" is a fair way to say it, and
        // it used to be `exhausts && legHours < horizon` — which only fired when
        // the leg drained the stack. A goal that needed 877.9M of a charm stack
        // worth 900M did not drain it, so the one-off rule never applied and the
        // step read "Master Tailoring Charm at 134.3B/hr" beside a duration of
        // 24 seconds. Whether a fallback leg happens to follow says nothing
        // about whether the first leg is an income.
        const capHours = Number.isFinite(cap) && perHour > 0 ? cap / perHour : Number.POSITIVE_INFINITY;

        legs.push({
            rate,
            gold,
            hours: legHours,
            units: goldPerUnit > 0 ? gold / goldPerUnit : null,
            exhausts,
            // A method whose entire remaining stock is gone inside an hour is a
            // windfall however much of it this leg draws; a method that never
            // runs out is an income however short this slice of it is
            oneOff: capHours < RATE_HORIZON_HOURS,
        });

        remaining -= gold;
        hours += legHours;
        if (eats) eaten.set(rate.itemHrid, num(eaten.get(rate.itemHrid)) + gold / goldPerUnit);

        // An uncapped method covers everything after it; nothing below it in
        // the ranking can improve on that
        if (!Number.isFinite(cap)) break;
    }

    return {
        legs,
        gold: wanted - remaining,
        hours: remaining > 0 ? null : hours,
        covered: remaining <= 0 && wanted > 0,
    };
}

/**
 * The legs of an earning plan, as one line of a step description.
 * @param {Object} plan - From {@link planEarnings}
 * @returns {string} e.g. "Decompose 1 Crossbow ★ (+851.2M one-off), then Milk a Cow at 12.4M/hr"
 */
function describeEarning(plan) {
    const named = plan.legs.slice(0, LEGS_IN_SENTENCE).map(describeLeg);
    const extra = plan.legs.length - named.length;
    if (extra > 0) named.push(`${extra} more method${extra === 1 ? '' : 's'}`);
    return named.join(', then ');
}

/**
 * The funding step a plan needs, if it needs one.
 *
 * A plan that spends more than the character holds is not wrong, it is
 * incomplete: the missing part is the grind that pays for it, and leaving it
 * out is what makes a "12M" price tag look affordable to somebody with 3M. The
 * step becomes a prerequisite of everything that spends, so it sorts to the top
 * on its own rather than by being pushed first.
 *
 * @param {Object} context - The planning context
 * @param {number} spend - Coins the rest of the plan spends
 * @param {Array<string>} spenderIds - Steps that do the spending
 * @param {{goalId?: string|null, use?: Map<string, number>}|null} [holds] - The goal, and the held copies it
 *   counts on (so its earning does not sell them; see {@link keepHeldStock})
 * @returns {{step: Object|null, warnings: Array<string>}} The step, if needed
 */
function fundingStep(context, spend, spenderIds, holds = null) {
    const have = num(context?.gold);
    const shortfall = Math.max(0, spend - have);
    if (shortfall <= 0) return { step: null, warnings: [] };

    // With nothing sold for the player to plan on, only the coins still needed are said
    const noMarket = ask(context, 'noMarket', [], false) === true;
    const { best, rates } = noMarket ? { best: null, rates: [] } : goldRates(context, holds);
    const earning = noMarket ? { legs: [], hours: null, covered: false } : planEarnings(rates, shortfall);
    if (!noMarket) noteRatesRead(context, rates, earning, true);
    const warnings = [];
    if (!noMarket && !best) {
        warnings.push('No earning rate could be measured, so the time to raise the shortfall is unknown.');
    } else if (!noMarket && !earning.covered) {
        warnings.push(
            `Nothing you can do covers the whole ${coins(shortfall)} — the methods ranked here run out of ` +
                `what they consume after ${coins(earning.gold)}.`
        );
    }

    const step = makeStep({
        id: 'fund',
        kind: 'earn',
        description: earning.legs.length
            ? `Earn ${coins(shortfall)} more coins — ${describeEarning(earning)}`
            : `Earn ${coins(shortfall)} more coins`,
        goldDelta: shortfall,
        timeHours: earning.hours,
        details: {
            have,
            spend,
            shortfall,
            rate: best || null,
            legs: earning.legs,
            covered: earning.covered,
            alternatives: rates.slice(0, ALTERNATIVES_LISTED),
            spenders: spenderIds,
            ledgerNotes: ledgerNotes(context, best),
        },
        progress: { current: have, target: spend, ratio: spend > 0 ? Math.min(1, have / spend) : 1 },
    });

    return { step, warnings };
}

/**
 * Attach the funding step to everything that spends, and return the full list.
 * @param {Object|null} funding - From {@link fundingStep}
 * @param {Array<Object>} steps - The spending steps
 * @returns {Array<Object>} Steps including the funding step, wired up
 */
function withFunding(funding, steps) {
    if (!funding) return steps;
    for (const step of steps) {
        if (step.goldDelta < 0 && !step.done) step.prerequisites.push(funding.id);
    }
    return [funding, ...steps];
}

/**
 * Plan "have N coins".
 * @param {Object} goal - A normalised gold goal
 * @param {Object} context - The planning context
 * @returns {{steps: Array<Object>, warnings: Array<string>, satisfied: boolean}}
 */
function planGoldGoal(goal, context) {
    const have = num(context?.gold);
    const target = num(goal.amount);
    const shortfall = Math.max(0, target - have);
    const satisfied = shortfall <= 0;

    const noMarket = ask(context, 'noMarket', [], false) === true;
    const { best, rates } = noMarket ? { best: null, rates: [] } : goldRates(context, { goalId: goal.id });
    const earning = noMarket ? { legs: [], hours: null, covered: false } : planEarnings(rates, shortfall);
    if (!noMarket) noteRatesRead(context, rates, earning, !satisfied);
    const warnings = [];
    if (!noMarket && !satisfied && !best) {
        warnings.push('No earning rate could be measured — train a gathering or production skill first.');
    } else if (!noMarket && !satisfied && !earning.covered) {
        warnings.push(
            `Nothing you can do covers the whole ${coins(shortfall)} — the methods ranked here run out of ` +
                `what they consume after ${coins(earning.gold)}.`
        );
    }

    const step = makeStep({
        id: 'earn',
        kind: 'earn',
        description: satisfied
            ? `Already holding ${coins(have)} coins`
            : earning.legs.length
              ? `Earn ${coins(shortfall)} coins — ${describeEarning(earning)}`
              : `Earn ${coins(shortfall)} ${noMarket ? 'more ' : ''}coins`,
        goldDelta: satisfied ? 0 : shortfall,
        timeHours: satisfied ? 0 : earning.hours,
        details: {
            target,
            have,
            shortfall,
            rate: best || null,
            legs: satisfied ? [] : earning.legs,
            covered: earning.covered,
            alternatives: rates.slice(0, ALTERNATIVES_LISTED),
            ledgerNotes: satisfied ? [] : ledgerNotes(context, best),
        },
        done: satisfied,
        progress: { current: Math.min(have, target), target, ratio: target > 0 ? Math.min(1, have / target) : 1 },
    });

    return { steps: [step], warnings, satisfied };
}

/** Coins cannot be bought off the marketplace, so they never belong on a shopping list */
const COIN_HRID = '/items/coin';

/**
 * The enhancement bill after its first goal item is already acquired.
 *
 * The path optimiser's bill is an *expectation*: the counts come out of the same
 * Markov chain the cost does, so they are the mean of a distribution rather than
 * a number of trips to the marketplace. Rounded up here because you cannot buy
 * 41.3 charms, and labelled as an estimate wherever it is offered.
 *
 * One base copy is dropped, because the plan already has a step that buys or
 * already holds it. That matters for a mirrored path, whose bill names several
 * copies — the plan really does need all of them, and the enhance step is where
 * the extras belong.
 *
 * @param {Object|null} run - An enhancement run from the `enhance` provider
 * @param {string} itemHrid - The goal item acquired by the plan's base step
 * @returns {Array<Object>} The bill with only that first base copy removed
 */
function enhancementBillAfterBase(run, itemHrid) {
    const bill = Array.isArray(run?.materialBill) ? run.materialBill : [];
    let coveredBase = 1;

    return bill.map((line) => {
        let count = num(line.count);
        if (line.kind === 'base' && line.itemHrid === itemHrid && coveredBase > 0) {
            const covered = Math.min(count, coveredBase);
            count -= covered;
            coveredBase -= covered;
        }
        return { ...line, count };
    });
}

/**
 * What an enhancement run would have you buy, as a list somebody can shop from.
 * @param {Object|null} run - Enhancement path with a material bill
 * @param {string} itemHrid - Goal item, whose first base copy is acquired separately
 * @returns {Array<{itemHrid: string, name: string, count: number}>} Purchases for the run
 */
function enhancementShoppingList(run, itemHrid) {
    const bill = enhancementBillAfterBase(run, itemHrid);

    const list = [];
    for (const line of bill) {
        if (!line?.itemHrid || line.itemHrid === COIN_HRID) continue;
        const count = num(line.count);
        if (!(count > 0)) continue;
        list.push({
            itemHrid: line.itemHrid,
            name: line.name || line.itemHrid.split('/').pop(),
            count: Math.ceil(count),
        });
    }
    return list;
}

/**
 * Plan "own this item at +N".
 *
 * Two decisions, in order. The base item is bought or crafted, whichever the
 * current book says is cheaper — and that answer flips with the market, which
 * is exactly why it is re-asked on every refresh rather than decided once. Then
 * the enhancement run, costed from the player's own bench unless they have
 * asked to see a professional's.
 *
 * @param {Object} goal - A normalised equipment goal
 * @param {Object} context - The planning context
 * @returns {{steps: Array<Object>, warnings: Array<string>, satisfied: boolean}}
 */
function planEquipmentGoal(goal, context) {
    // A goal saved under a belt's old hrid is planned under the name the game lists now (the record keeps its own)
    const itemHrid = ask(context, 'liveItemHrid', [goal.itemHrid], goal.itemHrid) || goal.itemHrid;
    const target = num(goal.enhancementLevel);
    const name = ask(context, 'itemName', [itemHrid], null) || itemHrid.split('/').pop();
    const owned = num(ask(context, 'ownedEnhancementLevel', [itemHrid], -1), -1);
    // Whether the +0 copy this goal holds is a bag copy: a worn one (not already some goal above's base) is used
    // first, and a worn copy is not one alchemy could sell
    const wornFree = num(ask(context, 'wornFree', [itemHrid], ask(context, 'wornCount', [itemHrid, 0], 0)));
    const baseFromBag = owned === 0 && !(wornFree > 0);

    const warnings = [];
    if (owned >= target) {
        return {
            steps: [
                makeStep({
                    id: 'own',
                    kind: 'acquire',
                    description: `Already own ${name}${target > 0 ? ` +${target}` : ''}`,
                    done: true,
                    details: { itemHrid, ownedEnhancementLevel: owned, baseFromBag },
                }),
            ],
            warnings,
            satisfied: true,
        };
    }

    const steps = [];
    const haveBase = owned >= 0;

    // --- The base item -----------------------------------------------------
    const acquisition = ask(context, 'acquire', [itemHrid], null);
    if (!haveBase && !acquisition) {
        warnings.push(`No price or recipe could be found for ${name}, so its cost is unknown.`);
    }

    // A craft the character cannot yet perform is a level goal hiding inside an
    // equipment goal; it has to be said out loud or the plan quotes a cost for
    // something that cannot be started.
    if (!haveBase && acquisition?.strategy === 'craft' && acquisition.eligibility?.status === 'unknown') {
        warnings.push(`Craft availability for ${name} is unknown because skill or tea data is missing.`);
    }
    const requires = Array.isArray(acquisition?.requires) ? acquisition.requires : [];
    const unmet = [];
    for (const requirement of requires) {
        const current = num(ask(context, 'skill', [requirement.skillHrid], null)?.level, 0);
        const canStart = canStartAction({
            requiredLevel: num(requirement.level),
            skillLevel: current,
            teaSkillLevelBonus: num(requirement.teaSkillLevelBonus),
            actionLevelBonus: num(requirement.actionLevelBonus),
        });
        if (canStart) continue;
        // The raw level that clears the start check: the requirement as raised by an Action Level tea,
        // less what a skill-level tea lifts
        const needed = Math.ceil(
            num(requirement.level) + Math.trunc(num(requirement.actionLevelBonus)) - num(requirement.teaSkillLevelBonus)
        );
        unmet.push({ ...requirement, level: Math.max(needed, current + 1), current });
    }

    const trainIds = [];
    if (!haveBase && acquisition?.strategy === 'craft') {
        for (const requirement of unmet) {
            const id = `train-${requirement.skillHrid.split('/').pop()}`;
            trainIds.push(id);
            const skillLabel = ask(context, 'skillName', [requirement.skillHrid], null) || requirement.skillHrid;
            const sub = planSkillGoal(
                { skillHrid: requirement.skillHrid, targetLevel: requirement.level },
                context,
                id
            );
            warnings.push(...sub.warnings);
            // Only the training step: the funding this plan needs is worked out
            // once at the end, over everything it spends rather than per sub-plan
            const trainStep = sub.steps.find((step) => step.kind === 'train');
            if (!trainStep) continue;
            trainStep.prerequisites = [];
            trainStep.description = `Reach ${skillLabel} ${requirement.level} to craft ${name}`;
            steps.push(trainStep);
        }
    }

    // Iron Cow: nothing is bought, so the steps say what to get and charge no market price
    const noMarket = ask(context, 'noMarket', [], false) === true;

    if (!haveBase) {
        const costKnown = acquisition != null && (noMarket || Number.isFinite(acquisition.totalCost));
        const cost = costKnown ? num(acquisition.totalCost) : 0;
        const strategy = acquisition?.strategy === 'craft' ? 'Craft' : 'Buy';
        const rival =
            acquisition?.strategy === 'craft'
                ? acquisition?.buyPrice != null
                    ? `buying would cost ${coins(acquisition.buyPrice)}`
                    : 'it cannot be bought'
                : acquisition?.craftCost != null
                  ? `crafting would cost ${coins(acquisition.craftCost)}`
                  : 'it has no recipe';

        steps.push(
            makeStep({
                id: 'base',
                kind: 'acquire',
                description: noMarket
                    ? `${strategy === 'Craft' ? 'Craft' : acquisition?.getVerb || 'Get'} ${name}` +
                      (strategy !== 'Craft' && acquisition?.where ? ` (${acquisition.where})` : '')
                    : costKnown
                      ? `${strategy} ${name} for ${coins(cost)} — ${rival}`
                      : `Acquire ${name} — cost unknown`,
                goldDelta: -cost,
                costKnown,
                timeHours: costKnown ? num(acquisition?.timeHours) : null,
                prerequisites: trainIds,
                // The name rides along so anything that offers to go and buy
                // this can say what it is buying without re-deriving it
                details: { itemHrid, itemName: name, ...(acquisition || {}) },
            })
        );
    } else {
        steps.push(
            makeStep({
                id: 'base',
                kind: 'acquire',
                description: `Already hold ${name}${owned > 0 ? ` +${owned}` : ''}`,
                done: true,
                details: { itemHrid, ownedEnhancementLevel: owned, baseFromBag },
            })
        );
    }

    // --- The enhancement run -----------------------------------------------
    if (target > 0) {
        const startLevel = Math.max(0, owned);
        const run = ask(context, 'enhance', [{ itemHrid, targetLevel: target, startLevel }], null);
        if (!run) {
            warnings.push(`${name} could not be costed to +${target} — it may not be enhanceable.`);
        }

        // The path calculator quotes a total that already contains a base item;
        // this plan buys that separately, so counting it here would charge for
        // it twice.
        // A path may have a finite total even when an ingredient has no market
        // price: the enhancement calculator prices that ingredient at 0.
        // The first base copy is covered by the acquire step, but every other
        // consumed line must have a price before this run has a complete cost.
        const remainingBill = enhancementBillAfterBase(run, itemHrid);
        const unpricedInputs = remainingBill.filter(
            (line) => line.count > 0 && (!(num(line.unitPrice) > 0) || line.partial === true)
        );
        const runCostKnown =
            run != null && (noMarket || (Number.isFinite(run.totalCost) && unpricedInputs.length === 0));
        if (unpricedInputs.length && !noMarket) {
            warnings.push(
                `${name} needs ${unpricedInputs.length} enhancement input price${unpricedInputs.length === 1 ? '' : 's'} that could not be read.`
            );
        }
        // A mirror total carries the primary copy at the price its leaf was costed at, which
        // is not always the bill's level-0 unit price; the bill is only the older fallback
        const billBasePrice = (run?.materialBill || []).find(
            (line) => line.kind === 'base' && line.itemHrid === itemHrid
        )?.unitPrice;
        const primaryBasePrice = run?.usedMirror
            ? Number.isFinite(run.primaryBaseCost)
                ? run.primaryBaseCost
                : num(billBasePrice)
            : num(run?.baseCost);
        let runCost = run && Number.isFinite(run.totalCost) ? Math.max(0, num(run.totalCost) - primaryBasePrice) : 0;
        // Only the coins the attempts charge are a spend when the materials cannot be bought
        if (noMarket) {
            runCost = remainingBill.reduce((sum, line) => sum + (line.itemHrid === COIN_HRID ? num(line.count) : 0), 0);
        }
        const bill = enhancementShoppingList(run, itemHrid);
        steps.push(
            makeStep({
                id: 'enhance',
                kind: 'enhance',
                description: runCostKnown
                    ? `Enhance ${name} +${startLevel} → +${target} — ${Math.round(num(run.attempts))} attempts, ` +
                      `${coins(runCost)} in ${noMarket ? 'coins' : 'materials'}${run.protectFrom > 0 ? ` (protect from +${run.protectFrom})` : ''}`
                    : `Enhance ${name} +${startLevel} → +${target} — cost unknown`,
                goldDelta: -runCost,
                costKnown: runCostKnown,
                timeHours: run && Number.isFinite(run.totalTimeSeconds) ? run.totalTimeSeconds / 3600 : null,
                prerequisites: ['base'],
                details: { itemHrid, startLevel, targetLevel: target, ...(run || {}), shoppingList: bill },
            })
        );
    }

    const spend = peakFunds(orderSteps(steps));
    // The +0 copy the plan enhances is not also sold to fund it
    const baseUse = new Map(baseFromBag ? [[itemHrid, 1]] : []);
    const { step: funding, warnings: fundingWarnings } = fundingStep(
        context,
        spend,
        steps.filter((step) => stepSpend(step) > 0).map((step) => step.id),
        { goalId: goal.id, use: baseUse }
    );
    warnings.push(...fundingWarnings);

    return { steps: withFunding(funding, steps), warnings, satisfied: false };
}

/**
 * The coins a step needs in hand, which is more than its net cost for a training
 * step: one completion's inputs have to be bought before the first sale can pay
 * for them, and a loss-making grind also has to carry the losses it has booked
 * by the time it buys the last batch. So the requirement is the startup bill
 * plus the net loss. That is slightly high (the final completion's own loss is
 * counted although its inputs are what the startup already covers), and chosen
 * over a max() because a max guarantees either the first purchase or the total
 * loss, never both. A profitable recipe needs only its startup.
 *
 * @param {Object} step - A plan step
 * @returns {number} Coins needed, never negative
 */
function stepSpend(step) {
    if (step.done) return 0;
    const net = Math.max(0, -step.goldDelta);
    const startup = step.kind === 'train' && step.costKnown !== false ? Math.max(0, num(step.details?.upfrontCost)) : 0;
    return net + startup;
}

/**
 * The most coins a plan needs in hand at any one moment, walking its steps in
 * the order they will be done.
 *
 * Each step's net loss accumulates for good; a training step's startup bill is
 * working capital, needed while the step runs and handed back after it (only the
 * net loss stays spent). So 100K of startup followed by a 1M purchase needs 1M,
 * not 1.1M, but the same purchase done first and the training after needs 1.1M.
 * Within one step the conservative net-plus-startup requirement of
 * {@link stepSpend} is kept.
 *
 * @param {Array<Object>} steps - Steps in the order they are done
 * @returns {number} Peak coins needed, never negative
 */
export function peakFunds(steps) {
    let spent = 0;
    let peak = 0;
    for (const step of Array.isArray(steps) ? steps : []) {
        const need = stepSpend(step);
        if (need <= 0) continue;
        peak = Math.max(peak, spent + need);
        spent += Math.max(0, -step.goldDelta);
    }
    return peak;
}

/**
 * How far the effective level sits below the effective requirement for a rate, at a given skill level.
 * Level efficiency is `max(0, effectiveLevel - effectiveRequirement)`, so an Action Level tea that raises
 * the requirement past the boosted level (the start check truncates it, the efficiency does not) leaves the
 * first levels of a climb buying no efficiency. Same quantity the action panel hands the calculator.
 *
 * @param {Object} rate - A measured rate (requiredLevel, actionLevelBonus, teaSkillLevelBonus)
 * @param {number} skillLevel - The skill level the climb starts from
 * @returns {number} Levels owed before level efficiency starts (0 or more)
 */
export function levelEfficiencyDeficit(rate, skillLevel) {
    const effectiveRequirement = num(rate.requiredLevel, 1) + num(rate.actionLevelBonus);
    const effectiveLevel = skillLevel + num(rate.teaSkillLevelBonus);
    return Math.max(0, effectiveRequirement - effectiveLevel);
}

/**
 * The level efficiency a rate earns at a skill level: the other side of {@link levelEfficiencyDeficit}.
 * @param {Object} rate - A measured rate
 * @param {number} skillLevel - A skill level
 * @returns {number} Efficiency points from level alone (0 or more)
 */
export function levelEfficiencyAt(rate, skillLevel) {
    const effectiveRequirement = num(rate.requiredLevel, 1) + num(rate.actionLevelBonus);
    return Math.max(0, skillLevel + num(rate.teaSkillLevelBonus) - effectiveRequirement);
}

/**
 * Whether the character can start a rate's action at a skill level, with the drinks it was measured under:
 * the game's own start rule (a skill-level tea lifts the level, an Action Level tea raises the requirement).
 *
 * @param {Object} rate - A measured rate
 * @param {number} skillLevel - The skill level to test
 * @returns {boolean} Whether the action can be started
 */
export function rateStartsAt(rate, skillLevel) {
    return canStartAction({
        requiredLevel: num(rate.requiredLevel, 1),
        skillLevel,
        teaSkillLevelBonus: num(rate.teaSkillLevelBonus),
        actionLevelBonus: num(rate.actionLevelBonus),
    });
}

/**
 * How long, and how many completions, one action takes from a level and XP to a target level.
 *
 * The quick estimate's own climb: enhancing (`flatRate`) divides the experience out, because it gains no
 * efficiency repeats as it levels; everything else is walked level by level by `calculateMultiLevelProgress`,
 * whose efficiency rises a point per level once the effective requirement is cleared.
 *
 * A rate's `totalEfficiency` was measured at one level and has that level's level efficiency inside it. A
 * climb starting somewhere else (a later stage of a route) swaps it for the starting level's, so the same
 * rate gives the same efficiency at the same level whichever stage reaches it.
 *
 * @param {Object} rate - A measured rate
 * @param {number} fromLevel - Level the climb starts at
 * @param {number} fromXp - Experience the climb starts with
 * @param {number} toLevel - Level the climb ends at
 * @param {Array<number>} table - The game's level experience table
 * @param {number} [measuredAtLevel] - The level the rate was measured at (defaults to `fromLevel`)
 * @returns {{timeHours: number|null, actionsNeeded: number|null, endXp: number}} Raw figures: an
 *   unusable rate can give `Infinity` or null, and the caller decides what that means
 */
export function climbWith(rate, fromLevel, fromXp, toLevel, table, measuredAtLevel = fromLevel) {
    if (rate.flatRate) {
        const remaining = Math.max(0, num(table[toLevel]) - fromXp);
        return {
            timeHours: num(rate.xpPerHour) > 0 ? remaining / num(rate.xpPerHour) : null,
            actionsNeeded: num(rate.xpPerAction) > 0 ? remaining / num(rate.xpPerAction) : null,
            endXp: fromXp + remaining,
        };
    }
    // Same level, same figure: the swap below only runs for a climb starting where it was not measured,
    // so the quick estimate's own numbers are untouched to the last bit
    const efficiency =
        measuredAtLevel === fromLevel
            ? num(rate.totalEfficiency)
            : num(rate.totalEfficiency) - levelEfficiencyAt(rate, measuredAtLevel) + levelEfficiencyAt(rate, fromLevel);
    const progress = calculateMultiLevelProgress(
        fromLevel,
        fromXp,
        toLevel,
        efficiency,
        num(rate.actionTime),
        num(rate.xpPerAction),
        table,
        levelEfficiencyDeficit(rate, fromLevel)
    );
    const actionsNeeded = progress.actionsNeeded;
    return {
        timeHours: progress.timeNeeded / 3600,
        actionsNeeded,
        endXp: fromXp + (Number.isFinite(actionsNeeded) ? actionsNeeded * num(rate.xpPerAction) : 0),
    };
}

/**
 * What a climb with one action costs or pays, in coins.
 *
 * Training is usually not free and occasionally pays; either way it is the same number, a signed delta. A
 * rate that could not be read is unknown, not free (`rateKnown` false, delta 0).
 *
 * The margin is per hour at the measured level, but efficiency rises as the climb goes and shortens later
 * cycles; the completions (and what each consumes) do not shrink. So a multi-level climb is costed per
 * completion, not by the shrinking duration. The hourly margin has a per-hour drink bill folded in. Drinks
 * are charged by the clock, so they follow the (shorter) duration; everything else follows the completions.
 * The market's absorption cap is charged against the real elapsed time the same way.
 *
 * @param {Object} rate - A measured rate
 * @param {number|null} actionsNeeded - Completions in the climb
 * @param {number|null} timeHours - Hours the climb takes
 * @returns {{goldDelta: number, rateKnown: boolean, drinkCost: number, unsoldProceeds: number}}
 *   `drinkCost` is the clock-charged part already inside the delta, `unsoldProceeds` the sale proceeds
 *   the market cap took back out of it
 */
export function climbGold(rate, actionsNeeded, timeHours) {
    const rateKnown = !rate || (rate.goldKnown !== false && Number.isFinite(rate.goldPerHour));
    const drinkPerHour = rate ? Math.max(0, num(rate.drinkCostPerHour)) : 0;
    // goldPerHour already has the market's absorption cap taken out at the starting pace. A climb that
    // speeds up completes more actions per hour, but the market does not absorb more per hour. So the
    // per-completion margin is rebuilt uncapped, and the cap is charged against the real elapsed time.
    const saleCap = Math.max(0, num(rate?.saleProceedsPerHour) - num(rate?.saleCapPerHour));
    const perCompletion =
        rate && !rate.flatRate && num(rate.actionsPerHour) > 0 && Number.isFinite(actionsNeeded) && timeHours !== null
            ? (num(rate.goldPerHour) + saleCap + drinkPerHour) / num(rate.actionsPerHour)
            : null;
    let goldDelta = 0;
    let drinkCost = 0;
    let unsoldProceeds = 0;
    if (rate && rateKnown) {
        if (perCompletion !== null) {
            drinkCost = drinkPerHour * timeHours;
            goldDelta = perCompletion * num(actionsNeeded) - drinkCost;
            if (saleCap > 0) {
                // proceeds credited = min(per-completion proceeds x completions, cap per hour x hours)
                const proceeds = (num(rate.saleProceedsPerHour) / num(rate.actionsPerHour)) * num(actionsNeeded);
                unsoldProceeds = Math.max(0, proceeds - num(rate.saleCapPerHour) * timeHours);
                goldDelta -= unsoldProceeds;
            }
        } else if (timeHours !== null) {
            goldDelta = num(rate.goldPerHour) * timeHours;
            drinkCost = drinkPerHour * timeHours;
        }
    }
    return { goldDelta, rateKnown, drinkCost, unsoldProceeds };
}

/**
 * The recurring teas (enhancing) a climb drinks, and how much of them is already in the bag.
 *
 * The hourly figure prices every tea drunk at market, but tea already in the bag is not bought again. Held
 * tea is reserved like any other material and only the shortfall beyond it is outlay; the economic cost
 * stays on the step. A shortfall of an unpriced tea is unknown.
 *
 * @param {Object} rate - A measured rate, with `teaBill` when it drinks by the clock
 * @param {number} timeHours - Hours the climb takes
 * @param {(itemHrid: string) => number} heldOf - How many of a tea are available to this climb
 * @returns {{teaNeeds: Array<Object>, teaHeldCredit: number, teaUnknown: boolean}}
 */
export function climbTeas(rate, timeHours, heldOf) {
    const teaNeeds = [];
    let teaUnknown = false;
    let teaHeldCredit = 0;
    if (!Array.isArray(rate?.teaBill)) return { teaNeeds, teaHeldCredit, teaUnknown };
    for (const tea of rate.teaBill) {
        const count = Math.ceil(num(tea.perHour) * timeHours - 1e-9);
        if (!tea.itemHrid || !(count > 0)) continue;
        const held = Math.min(count, Math.max(0, num(heldOf(tea.itemHrid))));
        teaNeeds.push({ itemHrid: tea.itemHrid, count, held, missing: count - held });
        // Credit at most the tea cost the hourly figure charged (fractional consumption), never the
        // rounded-up reservation count: a short climb must not turn a held tea into a profit
        if (tea.unitPrice > 0) teaHeldCredit += Math.min(held, num(tea.perHour) * timeHours) * tea.unitPrice;
        else if (count > held) teaUnknown = true;
    }
    return { teaNeeds, teaHeldCredit, teaUnknown };
}

/**
 * The actions a skill goal can use at a level, best experience per hour first — the quick estimate's choice.
 * @param {Array<Object>} rates - Measured rates for the skill
 * @param {number} level - The skill level
 * @returns {Array<Object>} Usable rates, best first
 */
export function startableRates(rates, level) {
    const usable = (Array.isArray(rates) ? rates : []).filter(
        (rate) => rate && num(rate.xpPerHour) > 0 && rateStartsAt(rate, level)
    );
    usable.sort((a, b) => num(b.xpPerHour) - num(a.xpPerHour));
    return usable;
}

/**
 * Plan "get this skill to level N".
 *
 * The action is chosen on experience per hour among what the level already
 * allows, and the climb is handed to `calculateMultiLevelProgress` rather than
 * divided out by hand — efficiency rises a point per level as you go, so a flat
 * division overstates the grind by more the longer it is.
 *
 * @param {Object} goal - A normalised skill goal
 * @param {Object} context - The planning context
 * @param {string} [stepId] - Step id to use, for a training step embedded in another plan
 * @returns {{steps: Array<Object>, warnings: Array<string>, satisfied: boolean}}
 */
function planSkillGoal(goal, context, stepId = 'train') {
    const { skillHrid } = goal;
    const target = num(goal.targetLevel);
    const label = ask(context, 'skillName', [skillHrid], null) || skillHrid.split('/').pop();
    const state = ask(context, 'skill', [skillHrid], null) || {};
    const level = num(state.level, 1);
    const experience = num(state.experience);

    const warnings = [];
    if (level >= target) {
        return {
            steps: [
                makeStep({
                    id: stepId,
                    kind: 'train',
                    description: `${label} is already ${level}`,
                    done: true,
                    details: { skillHrid, level, targetLevel: target },
                    progress: { current: level, target, ratio: 1 },
                }),
            ],
            warnings,
            satisfied: true,
        };
    }

    const rates = startableRates(ask(context, 'xpRates', [skillHrid], []) || [], level);
    const best = rates[0] || null;
    // The order is by experience, which no market volume moves; the coin side of these is all this step reads
    ask(context, 'noteTrainingRead', [rates.slice(0, ALTERNATIVES_LISTED).map((rate) => rate.actionHrid)]);

    const table = Array.isArray(context?.levelExperienceTable) ? context.levelExperienceTable : null;
    if (!best) warnings.push(`No ${label} action could be costed at this level.`);
    if (!table) warnings.push('The game has not sent the experience table yet, so the grind cannot be timed.');

    let timeHours = null;
    let actionsNeeded = null;
    if (best && table) {
        const climb = climbWith(best, level, experience, target, table);
        if (best.flatRate) {
            // Enhancing gains no efficiency repeats as it levels, so the
            // level-by-level climb would quietly shorten the grind
            timeHours = climb.timeHours;
            actionsNeeded = climb.actionsNeeded;
        } else {
            timeHours = num(climb.timeHours);
            actionsNeeded = num(climb.actionsNeeded);
        }
    }

    // A rate that could not be read is unknown, not free: it adds nothing to the
    // total but says so (costKnown false), rather than passing as a costless grind.
    const { goldDelta: climbDelta, rateKnown } = best
        ? climbGold(best, actionsNeeded, timeHours)
        : { goldDelta: 0, rateKnown: true };
    let goldDelta = climbDelta;

    // The market's volume for what this sells could not be read (the history pool was refusing requests),
    // so the sales above are counted at full price. Said out loud: the same action measured again, once the
    // pool answers, can come out far lower (a route search does exactly that)
    if (best && rateKnown && best.saleUnmeasured) {
        warnings.push(
            `${label}: market volume for ${best.saleUnmeasured} could not be checked, so its sales are counted ` +
                'at full price. If the market cannot absorb them the real cost is higher; Refresh to check again.'
        );
    }

    const teaNeeds = [];
    let teaUnknown = false;
    let teaHeldCredit = 0;
    if (best && rateKnown && timeHours !== null && Array.isArray(best.teaBill)) {
        const teas = climbTeas(best, timeHours, (itemHrid) => ask(context, 'owned', [itemHrid, goal.id], 0));
        teaNeeds.push(...teas.teaNeeds);
        teaUnknown = teas.teaUnknown;
        teaHeldCredit = teas.teaHeldCredit;
        goldDelta += teaHeldCredit;
        if (teaUnknown) {
            warnings.push(
                `${label}: a tea this climb drinks has no market price, so its cost is at least the figure shown.`
            );
        }
    }

    // The gold on a training step is a rate multiplied by a duration, and both
    // are estimates. Naming the rate is what makes an implausible total
    // attributable — "+523.2M" alone reads as a promise, "+523.2M at 7.4B/hr"
    // reads as the broken rate it came from.
    const goldNote = best && rateKnown && goldDelta !== 0 ? `, ${coins(best.goldPerHour)}/hr` : '';

    const step = makeStep({
        id: stepId,
        kind: 'train',
        description: best
            ? `Train ${label} ${level} → ${target} — ${best.label}` +
              (actionsNeeded !== null ? `, ${formatKMB(Math.round(actionsNeeded))} actions` : '') +
              (best.countsUpgradeCrafts ? ' (its upgrade items crafted too)' : '') +
              goldNote
            : `Train ${label} ${level} → ${target}`,
        goldDelta,
        costKnown: rateKnown && !teaUnknown,
        timeHours,
        details: {
            skillHrid,
            level,
            targetLevel: target,
            rate: best,
            ...(teaNeeds.length ? { allMaterials: teaNeeds.map(({ itemHrid, count }) => ({ itemHrid, count })) } : {}),
            ...(teaNeeds.length ? { teas: teaNeeds, teaHeldValue: teaHeldCredit } : {}),
            // One completion's inputs, which must be in hand before the first one can run
            upfrontCost: best && rateKnown ? Math.max(0, num(best.upfrontCost)) : 0,
            actionsNeeded,
            alternatives: rates.slice(0, ALTERNATIVES_LISTED),
        },
        progress: { current: level, target, ratio: target > 0 ? Math.min(1, level / target) : 1 },
    });

    const steps = [step];
    const spend = stepSpend(step);
    // Held teas the climb drinks are not also sold to fund it
    const teaUse = new Map(teaNeeds.map((tea) => [tea.itemHrid, tea.held]));
    const { step: funding, warnings: fundingWarnings } = fundingStep(context, spend, [step.id], {
        goalId: goal.id,
        use: teaUse,
    });
    warnings.push(...fundingWarnings);

    return { steps: withFunding(funding, steps), warnings, satisfied: false };
}

/**
 * Plan "get this house room to level N".
 * @param {Object} goal - A normalised house goal
 * @param {Object} context - The planning context
 * @returns {{steps: Array<Object>, warnings: Array<string>, satisfied: boolean}}
 */
function planHouseGoal(goal, context) {
    const { roomHrid } = goal;
    const target = num(goal.targetLevel);
    const name = ask(context, 'houseRoomName', [roomHrid], null) || roomHrid.split('/').pop();
    const level = num(ask(context, 'houseLevel', [roomHrid], 0));

    const warnings = [];
    if (level >= target) {
        return {
            steps: [
                makeStep({
                    id: 'build',
                    kind: 'build',
                    description: `${name} is already level ${level}`,
                    done: true,
                    details: { roomHrid, level, targetLevel: target },
                    progress: { current: level, target, ratio: 1 },
                }),
            ],
            warnings,
            satisfied: true,
        };
    }

    const cost = ask(context, 'houseCost', [roomHrid, level, target], null);
    if (!cost) warnings.push(`The upgrade cost for ${name} could not be read.`);

    const materials = Array.isArray(cost?.materials) ? cost.materials : [];
    const materialValue = materials.reduce((sum, material) => sum + num(material.totalValue), 0);
    const coinCost = num(cost?.coins);

    const steps = [];
    /** Held copies the upgrade uses, which its funding must not sell */
    const heldUse = new Map();

    if (materials.length) {
        // Materials the character already holds are not a purchase, and a plan
        // that bills for them is a plan that sends somebody shopping for what is
        // already in their bag.
        const shortfall = materials
            .map((material) => {
                // What this goal may plan against: the bag less every OTHER
                // plan's claim on it, never its own — see the `owned` provider
                const held = num(ask(context, 'owned', [material.itemHrid, goal.id], 0));
                const missing = Math.max(0, num(material.count) - held);
                const used = Math.min(held, num(material.count));
                if (used > 0) heldUse.set(material.itemHrid, num(heldUse.get(material.itemHrid)) + used);
                const unit = num(material.marketPrice, num(material.totalValue) / Math.max(1, num(material.count)));
                return { ...material, held, missing, missingValue: missing * unit, costKnown: unit > 0 };
            })
            .filter((material) => material.missing > 0);

        // Iron Cow: the materials are gathered or got, so no market value is a spend of this plan
        const noMarket = ask(context, 'noMarket', [], false) === true;
        const missingValue = noMarket ? 0 : shortfall.reduce((sum, material) => sum + material.missingValue, 0);
        const unknownMaterials = noMarket ? [] : shortfall.filter((material) => !material.costKnown);
        const vendorMaterials = noMarket ? [] : shortfall.filter((material) => material.vendorPriced);
        if (vendorMaterials.length) {
            warnings.push(
                `No market price for ${vendorMaterials.map((material) => material.name || material.itemHrid).join(', ')}: ` +
                    `counted at vendor price, so the coin figures for ${name} are likely too low.`
            );
        }
        if (unknownMaterials.length) {
            warnings.push(
                `${unknownMaterials.length} required material${unknownMaterials.length === 1 ? '' : 's'} for ${name} ` +
                    'have no market or vendor price; the displayed coin total is only a lower bound.'
            );
        }

        // A bag that looks full and a plan that says it is short is a mystery
        // unless the plan says who took the stock
        for (const material of shortfall) {
            const note = ask(context, 'reservationNote', [material.missing, material.itemHrid, goal.id], '');
            if (!note) continue;
            const itemName = ask(context, 'itemName', [material.itemHrid], null) || material.itemHrid;
            warnings.push(`${itemName}: ${note}`);
        }

        steps.push(
            makeStep({
                id: 'materials',
                kind: 'acquire',
                description: shortfall.length
                    ? `${noMarket ? 'Gather or get' : 'Buy'} ${shortfall.length} material` +
                      `${shortfall.length === 1 ? '' : 's'} for ${name} ${level} → ${target}` +
                      (noMarket
                          ? ''
                          : ` — ${vendorMaterials.length ? '≥ ' : ''}` +
                            (unknownMaterials.length ? `${coins(missingValue)}+ (price unknown)` : coins(missingValue)))
                    : `Materials for ${name} ${level} → ${target} are already held`,
                goldDelta: -missingValue,
                costKnown: unknownMaterials.length === 0,
                done: shortfall.length === 0,
                details: {
                    roomHrid,
                    materials: shortfall,
                    allMaterials: materials,
                    fullValue: materialValue,
                    vendorPriced: vendorMaterials.length > 0,
                },
            })
        );
    }

    steps.push(
        makeStep({
            id: 'build',
            kind: 'build',
            description: cost
                ? `Upgrade ${name} ${level} → ${target} — ${coins(coinCost)} in coins`
                : `Upgrade ${name} ${level} → ${target} — cost unknown`,
            goldDelta: -coinCost,
            costKnown: Boolean(cost),
            timeHours: cost ? 0 : null,
            prerequisites: materials.length ? ['materials'] : [],
            details: {
                roomHrid,
                fromLevel: level,
                toLevel: target,
                coins: coinCost,
                totalValue: num(cost?.totalValue),
            },
            progress: { current: level, target, ratio: target > 0 ? Math.min(1, level / target) : 1 },
        })
    );

    const spend = steps.reduce((sum, step) => (step.done ? sum : sum + Math.max(0, -step.goldDelta)), 0);
    const { step: funding, warnings: fundingWarnings } = fundingStep(
        context,
        spend,
        steps.filter((step) => step.goldDelta < 0).map((step) => step.id),
        { goalId: goal.id, use: heldUse }
    );
    warnings.push(...fundingWarnings);

    return { steps: withFunding(funding, steps), warnings, satisfied: false };
}

/**
 * A one-line name for a goal, for the goal list and the plan header.
 * @param {Object} goal - A normalised goal
 * @param {Object} [context] - The planning context, for item and skill names
 * @returns {string} The title
 */
export function describeGoal(goal, context = {}) {
    if (!goal) return 'Unknown goal';
    switch (goal.type) {
        case 'gold':
            return `Have ${coins(goal.amount)} coins`;
        case 'equipment': {
            const name = ask(context, 'itemName', [goal.itemHrid], null) || goal.itemHrid.split('/').pop();
            return `Own ${name}${goal.enhancementLevel > 0 ? ` +${goal.enhancementLevel}` : ''}`;
        }
        case 'skill': {
            const name = ask(context, 'skillName', [goal.skillHrid], null) || goal.skillHrid.split('/').pop();
            return `${name} ${goal.targetLevel}`;
        }
        case 'house': {
            const name = ask(context, 'houseRoomName', [goal.roomHrid], null) || goal.roomHrid.split('/').pop();
            return `${name} ${goal.targetLevel}`;
        }
        default:
            return 'Unknown goal';
    }
}

/** A plan's warnings, without the ones about prices for a character that cannot buy */
function playerWarnings(warnings, noMarket) {
    return warnings.filter((warning) => warning && !(noMarket && /market|price/i.test(warning)));
}

/**
 * Plan one goal.
 *
 * @param {Object} rawGoal - A goal, normalised or not
 * @param {Object} context - The planning context; see the module doc
 * @returns {Object|null} `{goalId, type, title, steps, totals, satisfied, confidence, warnings}`,
 *   or null when the goal is not one this version can plan
 */
export function planGoal(rawGoal, context = {}) {
    const goal = normalizeGoal(rawGoal);
    if (!goal) return null;

    let result;
    try {
        switch (goal.type) {
            case 'gold':
                result = planGoldGoal(goal, context);
                break;
            case 'equipment':
                result = planEquipmentGoal(goal, context);
                break;
            case 'skill':
                result = planSkillGoal(goal, context);
                break;
            case 'house':
                result = planHouseGoal(goal, context);
                break;
            default:
                return null;
        }
    } catch (error) {
        console.error('[GoalPlanner] Planning a goal failed:', error);
        result = {
            steps: [],
            warnings: [`This goal could not be planned: ${error.message}`],
            satisfied: false,
        };
    }

    const steps = orderSteps(result.steps);
    const ownCostUnknown = steps.some((step) => !step.done && step.costKnown === false);
    if (ownCostUnknown) {
        result.warnings.push('The full funding requirement is unknown until the missing prices are available.');
        const funding = steps.find((step) => step.kind === 'earn' && step.id === 'fund');
        if (funding) funding.description = funding.description.replace(/^Earn /, 'Earn at least ');
    }
    const totals = summarize(steps);
    const noMarket = ask(context, 'noMarket', [], false) === true;

    // A goal planned after one whose cost could not be fully priced sees more
    // free coins than it really has: the ledger only reserves what it could
    // price (see `record`), so the "have" this goal was planned against is an
    // upper bound, not a fact. Its own totals lean on that "have" through the
    // funding step, so they are a bound too, even though every step of this
    // goal itself priced cleanly.
    const fundingBoundBecause = ask(context, 'fundingUncertainBecause', [], []) || [];
    totals.fundingBound = fundingBoundBecause.length > 0;
    totals.fundingBoundBecause = fundingBoundBecause;
    if (totals.fundingBound && !ownCostUnknown) {
        const funding = steps.find((step) => step.kind === 'earn' && step.id === 'fund');
        if (funding) funding.description = funding.description.replace(/^Earn /, 'Earn at least ');
        const who = fundingBoundBecause.map((title) => `'${title}'`).join(' and ');
        result.warnings.push(
            `Free coins may be overstated: ${who} has a coin cost that could not be fully priced, so it has not ` +
                `all been reserved yet.`
        );
    }

    return {
        goalId: goal.id,
        goal,
        type: goal.type,
        title: describeGoal(goal, context),
        steps,
        totals,
        satisfied: Boolean(result.satisfied),
        confidence: {
            // Every figure below leans on the order book except a pure level
            // grind, and even that is priced when it earns or spends
            priceDependent: true,
            note: noMarket
                ? ''
                : context?.pricingNote ||
                  'Costs are priced against the market data now loaded, and move with it. Re-price before committing.',
            warnings: playerWarnings(result.warnings, noMarket),
        },
        warnings: playerWarnings(result.warnings, noMarket),
        computedAt: num(context?.now, Date.now()),
    };
}

/**
 * Owner-id prefix the planner claims stock under, one owner per goal.
 *
 * Here rather than beside the context so it survives a caller that doubles the
 * context module: it is the identity every `goal:` claim in the ledger is
 * written and swept under, and a mocked-away prefix would sweep nothing.
 */
export const RESERVATION_OWNER_PREFIX = 'goal:';

/**
 * What a finished plan claims of the bag, for the reservation ledger.
 *
 * The FULL requirement of each acquire step, not the shortfall: a goal that
 * needs 500 logs has claimed 500 logs whether or not it is holding them, and
 * claiming only the part it is short of would leave the part it holds looking
 * free to every other plan — which is the bug the ledger exists to stop.
 *
 * @param {Object} plan - A plan from {@link planGoal}
 * @returns {Array<{itemHrid: string, count: number}>} Lines to reserve
 */
export function reservationLines(plan) {
    const lines = [];
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    for (const step of steps) {
        // A step that is done has consumed nothing yet if a step still to do builds on it: stock bought for
        // (or already held toward) a house upgrade stays claimed until the upgrade has used it
        const stillNeeded = steps.some(
            (other) => !other?.done && Array.isArray(other?.prerequisites) && other.prerequisites.includes(step?.id)
        );
        if (step?.done && !stillNeeded) continue;
        // An enhancement names what it consumes in its shopping list
        const materials = step?.details?.allMaterials || step?.details?.materials || step?.details?.shoppingList;
        for (const material of Array.isArray(materials) ? materials : []) {
            const count = Math.floor(num(material?.count));
            if (!material?.itemHrid || !(count > 0)) continue;
            lines.push({ itemHrid: material.itemHrid, count });
        }
    }
    return lines;
}

/**
 * Plan a list of goals, sharing one bagful of inputs and one pile of coins between them.
 *
 * ## What this costs
 *
 * Nothing that shows. The expensive half of a refresh is
 * `buildPlannerContext` — a few hundred profit calculations to rank every
 * activity — and that still happens exactly once, before this is called. What
 * the ledger adds is one pass over the rate list per goal (to subtract what has
 * been claimed) plus a walk of each finished plan's steps, so replanning N goals
 * is O(N × rates) on top of the O(N) planning that was already happening. With
 * the rate list capped in the low hundreds and goal lists in the low tens, that
 * is microseconds against a refresh measured in seconds. (That is the planning alone: with inventory
 * reservations on, the UI then records one reservation per goal, serially, and a long list pays for that.)
 *
 * Which is why every goal is replanned whenever any goal changes rather than
 * patched: the plans are no longer independent, and the memoised providers on
 * the context mean the second pass over the same goals costs almost nothing.
 *
 * @param {Array<Object>} goals - Goals, normalised or not, in the order they are displayed
 * @param {Object} context - The planning context
 * @returns {Array<Object>} One plan per goal that could be planned
 */
export function planGoals(goals, context = {}) {
    const list = Array.isArray(goals) ? goals : [];
    const ledger = createResourceLedger(num(context?.gold));
    const asking = askingFor(list, context);

    const plans = [];
    for (const goal of list) {
        const own = asking(goal);
        let plan = planGoal(goal, ledger.view(context, own));
        if (!plan) continue;
        // Training a goal above already paid for is known only once the plan names it
        const sharedGold = ledger.sharedTraining(plan);
        if (sharedGold > 0) {
            plan = planGoal({ ...goal, id: plan.goalId }, ledger.view(context, { ...own, sharedGold }));
        }
        ledger.noteShared(plan);
        ledger.record(plan);
        plans.push(plan);
    }
    return plans;
}

/**
 * What {@link createResourceLedger}'s `view` needs to know of a goal, from the whole list.
 * @param {Array<Object>} goals - Goals in the order they are displayed
 * @param {Object} context - The planning context
 * @returns {(goal: Object) => {track: string|null, sharers: Array<string>}} By goal
 */
function askingFor(goals, context) {
    const trackOf = (goal) => goalTrack(goal, (hrid) => ask(context, 'liveItemHrid', [hrid], hrid) || hrid);
    const byTrack = new Map();
    for (const goal of goals) {
        const track = trackOf(goal);
        if (track && goal.id) byTrack.set(track, [...(byTrack.get(track) || []), goal.id]);
    }
    return (goal) => {
        const track = trackOf(goal);
        return { track, sharers: (byTrack.get(track) || []).filter((id) => id !== goal.id) };
    };
}

/**
 * What every plan claims of the bag together, for the reservation ledger: {@link reservationLines} per plan, with
 * the stock two goals on one skill, room or item share claimed once, by the one that goes furthest.
 *
 * @param {Array<Object>} plans - Plans from {@link planGoals}
 * @returns {Array<{plan: Object, lines: Array<{itemHrid: string, count: number}>}>} One entry per plan; no lines
 *   where another plan's claim covers it
 */
export function reservationClaims(plans) {
    const claims = plans.map((plan) => ({ plan, lines: reservationLines(plan) }));
    const furthest = new Map();
    for (const claim of claims) {
        const track = goalTrack(claim.plan.goal);
        // A plan that could not read its bill claims nothing, so it cannot stand in for one that did
        if (!track || !claim.lines.length) continue;
        const best = furthest.get(track);
        // An equipment goal names its target `enhancementLevel`, as `planParts` reads it
        const level = ({ goal }) => num(goal?.targetLevel, num(goal?.enhancementLevel));
        if (!best || level(claim.plan) > level(best.plan)) furthest.set(track, claim);
    }
    return claims.map((claim) => {
        const best = furthest.get(goalTrack(claim.plan.goal));
        return best && best !== claim ? { ...claim, lines: [] } : claim;
    });
}

/**
 * The context a goal plans against, rebuilt from plans already made: the same ledger view
 * {@link planGoals} gave that goal, without planning anything again.
 *
 * @param {Array<Object>} goals - Goals in the order they are displayed
 * @param {Array<Object>} plans - Plans from {@link planGoals} for those goals
 * @param {Object} context - The planning context
 * @param {string} goalId - The goal whose view is wanted
 * @returns {Object} The context with what the goals above it have claimed already taken out
 */
export function ledgerViewFor(goals, plans, context, goalId) {
    const ledger = createResourceLedger(num(context?.gold));
    const byGoal = new Map((Array.isArray(plans) ? plans : []).map((plan) => [plan?.goalId, plan]));
    for (const goal of Array.isArray(goals) ? goals : []) {
        if (goal?.id === goalId) break;
        const plan = byGoal.get(goal?.id);
        if (plan) ledger.record(plan);
    }
    const asked = (Array.isArray(goals) ? goals : []).find((goal) => goal?.id === goalId);
    return ledger.view(context, asked ? askingFor(goals, context)(asked) : {});
}

export default {
    GOAL_TYPES,
    RATE_HORIZON_HOURS,
    normalizeGoal,
    describeGoal,
    planGoal,
    planGoals,
    reservationLines,
    reservationClaims,
    RESERVATION_OWNER_PREFIX,
    planEarnings,
    describeLeg,
    sustainableGold,
    createResourceLedger,
    ledgerViewFor,
    orderSteps,
    summarize,
};
