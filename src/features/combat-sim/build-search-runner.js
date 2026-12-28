/**
 * Best build for one fight: the runner around the search.
 *
 * It turns a build into a figure by running the Combat Sim (`measure`, behind one limiter and one AbortSignal),
 * finds what the player's own tools already propose (the best single row and today's budget plan, the latter by the
 * shipped planner and its confirming run), hands the search core those as starts, and judges the answer once more on
 * seeds the search never used.
 *
 * The unacceptable outcome is a build shown as better that is worse. So the answer is called better only when a
 * verify on fresh seeds says so against the best of what is worn and today's plan, and a build whose running cost
 * has no price is never ranked on profit. A build that dies more than the worn one is kept and marked, never filtered.
 *
 * The sims and the planner are injected, so the whole thing runs against fakes, and so the planner (which lives with
 * the panel) is not imported from here.
 *
 * @module build-search-runner
 */

import { runSimulation } from './combat-sim-runner.js';
import {
    applyCandidateToDTO,
    computeMetrics,
    confirmUpgradeBudgetPlan,
    newlyEstimatedCosts,
} from './upgrade-advisor.js';
import { settleTalismans } from './build-moves-talismans.js';
import { BUILD_SEARCH_LIMITS, EXTRAS_SHARE, provenBetter, searchBuild, searchExtras } from './build-search.js';
import { pairedDiff } from './trigger-tuning.js';
import { classifyVerdict } from './verify-runner.js';
import { concurrency, createLimiter } from './trigger-optimizer.js';
import { TASK_DAMAGE_OFF } from './engine/task-damage-mode.js';

/** Simulated hours a search may spend, by the size the player picks */
export const BUILD_SEARCH_SIZES = Object.freeze({
    quick: Object.freeze({ hours: 3000 }),
    standard: Object.freeze({ hours: 6000 }),
    thorough: Object.freeze({ hours: 12000 }),
});

/** The final verify: seeds, and simulated hours on each */
export const BUILD_VERIFY = Object.freeze({ seeds: 8, hours: 50 });

/** How far past the search's first seed the final verify begins. The search uses a few hundred at the very most */
export const VERIFY_SEED_OFFSET = 1_000_000;

/** The starts' names, as the core reports them in `startedFrom` / `keptFrom` */
export const SINGLE_START = 'single';
export const PLAN_START = 'plan';

/** The figure the objective reads from a run's metrics */
const figureOf = (metrics, objective) => (objective === 'profit' ? metrics.profitPerHour : metrics.xpPerHour);

const average = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

/**
 * `measure` for the search core, on `runSimulation`.
 *
 * Every call takes a slot of one limiter, so a whole round asked for at once queues here; once `signal` aborts the
 * queued ones are refused without starting and the running ones are stopped by the signal. The build given is never
 * changed. Each distinct failure is logged once (the core swallows them), and a stop is not logged.
 *
 * @param {Object} params
 * @param {Object} params.gameData - From `buildGameDataPayload`
 * @param {Array<Object>} params.playerDTOs - The party as simulated (one player for v1)
 * @param {number} [params.playerIndex=0] - Which of them the builds replace
 * @param {string} params.zoneHrid
 * @param {number} params.difficultyTier
 * @param {Object} [params.communityBuffs]
 * @param {'xp'|'profit'} [params.objective='xp'] - On profit a run with a running cost nothing prices is refused
 * @param {number|null} [params.saleTaxRate] - As in `computeMetrics`
 * @param {Map} [params.priceCache] - One set of held prices for every run compared
 * @param {AbortSignal} [params.signal] - Stops running sims and drops queued ones
 * @param {Function} [params.simulate] - `runSimulation`
 * @param {number} [params.lanes] - Sims at once
 * @returns {{measure: Function, metricsOf: Function}} `measure(build, hours, seed)` resolves to the objective an
 *   hour; `metricsOf` to the run's whole metrics, whatever they left unpriced
 */
export function createMeasure({
    gameData,
    playerDTOs,
    playerIndex = 0,
    zoneHrid,
    difficultyTier,
    communityBuffs,
    objective = 'xp',
    saleTaxRate = null,
    priceCache = new Map(),
    signal,
    simulate = runSimulation,
    lanes = concurrency(),
}) {
    const limit = createLimiter(Math.max(1, lanes));
    const playerHrid = playerDTOs[playerIndex].hrid;
    const logged = new Set();

    const report = (error) => {
        const message = error?.message || String(error);
        if (signal?.aborted || logged.has(message)) return;
        logged.add(message);
        console.error('[BuildSearch] A build could not be measured:', message);
    };

    /** Metrics of one run */
    const metricsOf = async (build, hours, seed) => {
        // Cloned now: the caller's object may change before a slot frees
        const dto = { ...structuredClone(build), hrid: playerHrid };
        try {
            return await limit(async () => {
                if (signal?.aborted) throw new Error('Simulation canceled.');
                const result = await simulate(
                    {
                        gameData,
                        playerDTOs: playerDTOs.map((player, i) => (i === playerIndex ? dto : structuredClone(player))),
                        zoneHrid,
                        difficultyTier,
                        hours,
                        communityBuffs,
                        seed,
                        taskDamageMode: TASK_DAMAGE_OFF,
                    },
                    null,
                    // One worker so a shared seed draws one stream for every build, and no preempting: the default
                    // would cancel the run beside this one
                    { workers: 1, preempt: false, signal }
                );
                return computeMetrics(result, gameData, playerHrid, hours, { priceCache, saleTaxRate });
            });
        } catch (error) {
            report(error);
            throw error;
        }
    };

    const measure = async (build, hours, seed) => {
        const metrics = await metricsOf(build, hours, seed);
        const unpriced = objective === 'profit' ? metrics.unpricedCost || [] : [];
        const figure = figureOf(metrics, objective);
        if (unpriced.length || !Number.isFinite(figure)) {
            const error = new Error(
                unpriced.length
                    ? `No price for a running cost: ${unpriced.join(', ')}`
                    : 'A run came back without a figure'
            );
            report(error);
            throw error;
        }
        return figure;
    };

    return { measure, metricsOf };
}

/**
 * The best single row of an analysis, as a build to start from: the largest gain on the objective among rows the
 * player can afford. On profit a row whose running cost has no price is left out.
 *
 * @param {Object} params
 * @param {Array<Object>} params.rows - Analysis rows (`{candidate, cost, metrics, costUnpriced}`)
 * @param {Object} params.base - The worn build
 * @param {Object} params.baseline - Its metrics, on the rows' own basis
 * @param {'xp'|'profit'} params.objective
 * @param {number} params.budget - Coins; a row without a finite cost within it is left out
 * @param {Object} [params.gameData]
 * @returns {{row: Object, build: Object}|null} Null when no row gains anything
 */
export function bestSingleRow({ rows, base, baseline, objective, budget, gameData }) {
    const ceiling = budget > 0 ? budget : 0;
    const best = (rows || [])
        .filter((row) => row?.candidate && row.candidate.type !== 'combat_level')
        .filter((row) => Number.isFinite(row.cost) && row.cost <= ceiling && row.metrics)
        .filter((row) => objective !== 'profit' || !row.costUnpriced?.length)
        .map((row) => ({ row, gain: figureOf(row.metrics, objective) - figureOf(baseline, objective) }))
        .filter((entry) => entry.gain > 0)
        .sort((a, b) => b.gain - a.gain);
    for (const { row } of best) {
        try {
            return { row, build: applyCandidateToDTO(base, row.candidate, gameData) };
        } catch {
            // A row that no longer applies is not the answer; the next one may
        }
    }
    return null;
}

/**
 * Today's plan as a build: the shipped budget planner over an analysis' rows, then the shipped confirming run of the
 * whole basket, which also refuses a basket that cannot be worn at once.
 *
 * `confirmUpgradeBudgetPlan` runs a sim that preempts unscoped ones, so call this before the search, not beside it.
 *
 * @param {Object} params
 * @param {Array<Object>} params.rows - Analysis rows
 * @param {number} params.budget - Coins
 * @param {'xp'|'profit'} params.objective - The plan's metric key
 * @param {Object} params.context - The analysis `context` (`confirmUpgradeBudgetPlan`)
 * @param {Function} params.planBudget - `planUpgradeBudget`
 * @param {Function} [params.confirm] - `confirmUpgradeBudgetPlan`
 * @returns {Promise<{build: Object|null, cost: number, picks: Array<Object>, reason?: string}>} `build` is null when
 *   the plan buys nothing or could not be confirmed, with the reason
 */
export async function todaysPlanStart({
    rows,
    budget,
    objective,
    context,
    planBudget,
    confirm = confirmUpgradeBudgetPlan,
}) {
    const plan = planBudget(rows, budget, { baseline: context?.baseline, metricKey: objective });
    const picks = plan?.picks || [];
    const none = (reason) => ({ build: null, cost: 0, picks, reason });
    if (plan?.blocked?.length) return none(plan.blocked[0].reason);
    if (!picks.length) return none('The plan is empty.');
    const confirmed = await confirm(picks, context);
    if (!confirmed?.ok) return none(confirmed?.reason || 'The plan could not be confirmed.');
    const worn = context.playerDTOs[context.playerIndex];
    const build = picks.reduce((dto, pick) => applyCandidateToDTO(dto, pick.candidate, context.gameData), worn);
    return { build, cost: confirmed.totalCost, picks };
}

/**
 * Judge builds against each other on the same seeds, which the search never used.
 * @returns {Promise<Array<{figures: number[], deaths: number, unpriced: string[], running: number,
 *   runningUnpriced: string[], metrics: Object}|null>>} One per build; null for a build any of whose runs failed or, on profit, left a running cost unpriced
 */
async function verifyBuilds({ builds, metricsOf, objective, seeds, hours, firstSeed }) {
    return Promise.all(
        builds.map(async (build) => {
            try {
                const runs = await Promise.all(
                    Array.from({ length: seeds }, (_, k) => metricsOf(build, hours, (firstSeed + k) >>> 0))
                );
                if (objective === 'profit' && runs.some((m) => m.unpricedCost?.length)) return null;
                const figures = runs.map((m) => figureOf(m, objective));
                if (!figures.every(Number.isFinite)) return null;
                return {
                    figures,
                    deaths: average(runs.map((m) => m.deathsPerHour || 0)),
                    unpriced: [...new Set(runs.flatMap((m) => m.unpriced || []))],
                    running: average(runs.map((m) => m.costPerHour || 0)),
                    runningUnpriced: [...new Set(runs.flatMap((m) => m.unpricedCost || []))],
                    metrics: runs[0],
                };
            } catch {
                return null;
            }
        })
    );
}

/** Whether `a` clears `b`'s figure on the same seeds: the verify runner's own 95% paired t bound */
function confirmedOver(a, b) {
    const diff = pairedDiff(a.figures, b.figures);
    return classifyVerdict({ mean: diff.mean, se: diff.se, seeds: diff.n }) === 'confirmed';
}

/**
 * Search for the best build for one fight and verify it.
 *
 * @param {Object} params - Also everything `createMeasure` takes
 * @param {Object} params.base - The worn build
 * @param {Array<Object>} params.moves - From `buildMoves`
 * @param {(build: Object) => number} params.costOf - From `buildMoves`
 * @param {number} [params.budget=0] - Coins, for the search's `costOf` ceiling
 * @param {Object|null} [params.single] - The best single change as a build (`bestSingleRow`)
 * @param {Object|null} [params.plan] - Today's plan as a build (`todaysPlanStart`)
 * @param {'quick'|'standard'|'thorough'} [params.size='standard']
 * @param {Object} [params.limits] - Over the size's: see `BUILD_SEARCH_LIMITS`
 * @param {Function} [params.search] - The core, `searchBuild`
 * @param {Array<Object>} [params.extraMoves] - From `buildMoves`: tried once the answer below is settled, from the
 *   build it shows, and taken only when confirmed over it on the same verify seeds. None, and nothing is simulated
 * @param {(build: Object, objective: string) => number} [params.guess] - From `buildMoves`: which to try first
 * @param {(build: Object) => number} [params.extraCostOf] - `costOf` for `extraMoves`, when `costOf` refuses what
 *   only they change
 * @param {Object} [params.verify] - `{seeds, hours, firstSeed}` over `BUILD_VERIFY`
 * @param {AbortSignal|null} [params.signal]
 * @param {Function} [params.onProgress] - Called with `{stage: 'search'|'verify'|'extras'|'confirm'}`
 * @returns {Promise<BuildSearchRun>} Never rejects because of a sim, a move or a stop
 *
 * @typedef {Object} BuildSearchRun
 * @property {'better'|'plan'|'worn'|'stopped'|'no-moves'|'unmeasured'|'unpriced-cost'} ending - What to say:
 *   'better' the search's build is confirmed; 'plan' today's plan is shown; 'worn' nothing beats what is worn;
 *   'stopped' before the verify finished; 'no-moves' nothing to try and no plan; 'unmeasured' the worn build could
 *   not be simulated; 'unpriced-cost' profit cannot be ranked, the worn build's running cost has no price
 * @property {'search'|'plan'|'worn'} shown - Which of the three figures is the answer
 * @property {Object} build - The shown build
 * @property {Object|null} candidate - What the search reached, when it is not the worn build; unverified after a stop
 * @property {{worn: Object|null, plan: Object|null, search: Object|null}} figures - `{figure, deaths, cost, running,
 *   runningUnpriced}` from the verify: `figure` in the objective's unit, `cost` by `costOf` (null when it has no price
 *   there), `running` the food and coffee an hour, without those named in `runningUnpriced`
 * @property {boolean} diesMore - The shown build dies more an hour than the worn one
 * @property {boolean} planUnaffordable - `costOf` cannot price today's plan within the budget, so the search did not
 *   start from it. It is still what the answer is verified against
 * @property {string[]} unpricedDrops - Drops counted at zero in the shown figures: profit is a floor
 * @property {string[]} unpricedCosts - On 'unpriced-cost', the running costs of the worn build that have no price
 * @property {string[]} estimatedCosts - Running costs of the shown build, priced from the market value and not a
 *   quote, that move its comparison with the worn one
 * @property {Array<string>} path
 * @property {string|null} stoppedBy - The core's
 * @property {number} simHours - The search's; the verify is on top
 * @property {number} verifyHours
 * @property {{leftOut: number, stopped: boolean, untried: ''|'none'|'cost'|'time'|'sims'|'failed'}|null} extras - What
 *   became of `extraMoves`: null when there were none or the answer never got as far; `stopped` when a stop cut them
 *   short and `untried` 'failed' when an error did, and the answer is the one settled before; else `untried` says why
 *   not one change was simulated, and is '' when some were
 */
export async function runBuildSearch(params) {
    const {
        base,
        moves = [],
        costOf,
        budget = 0,
        single = null,
        plan = null,
        size = 'standard',
        limits = {},
        objective = 'xp',
        search = searchBuild,
        extraMoves = [],
        extraSearch = searchExtras,
        guess,
        extraCostOf = costOf,
        verify = {},
        onProgress,
    } = params;
    // Every sim is scoped to a signal, so the panel's other runs cannot cancel them and a stop reaches them all
    const signal = params.signal || new AbortController().signal;
    const { measure, metricsOf } = createMeasure({ ...params, signal });
    const searchLimits = { ...(BUILD_SEARCH_SIZES[size] || BUILD_SEARCH_SIZES.standard), ...limits };
    const seeds = Math.max(2, verify.seeds ?? BUILD_VERIFY.seeds);
    const hours = verify.hours ?? BUILD_VERIFY.hours;
    const firstSeed = verify.firstSeed ?? (searchLimits.seed ?? 1) + VERIFY_SEED_OFFSET;

    const priceOf = (build, price = costOf) => {
        try {
            const cost = price(build);
            return Number.isFinite(cost) && cost >= 0 ? cost : null;
        } catch {
            return null;
        }
    };
    const planCost = plan ? priceOf(plan) : null;

    const answer = {
        ending: 'worn',
        shown: 'worn',
        build: structuredClone(base),
        candidate: null,
        figures: { worn: null, plan: null, search: null },
        diesMore: false,
        planUnaffordable: Boolean(plan) && (planCost === null || planCost > Math.max(0, budget)),
        unpricedDrops: [],
        unpricedCosts: [],
        estimatedCosts: [],
        path: [],
        stoppedBy: null,
        simHours: 0,
        verifyHours: 0,
        extras: null,
    };
    const finish = (ending) => ({ ...answer, ending });

    if (signal.aborted) return finish('stopped');

    // On profit, the worn build says first whether there is a ranking at all
    if (objective === 'profit') {
        let worn;
        try {
            worn = await metricsOf(base, hours, firstSeed >>> 0);
        } catch {
            return finish(signal.aborted ? 'stopped' : 'unmeasured');
        }
        answer.verifyHours += hours;
        if (worn.unpricedCost?.length) {
            answer.unpricedCosts = [...worn.unpricedCost];
            return finish('unpriced-cost');
        }
    }

    onProgress?.({ stage: 'search' });
    const found = await search({
        base,
        starts: [
            ...(single ? [{ name: SINGLE_START, build: single }] : []),
            ...(plan ? [{ name: PLAN_START, build: plan }] : []),
        ],
        moves,
        measure,
        costOf,
        budget,
        limits: searchLimits,
        signal,
    });
    const reached = JSON.stringify(found.build) !== JSON.stringify(base) ? found.build : null;
    Object.assign(answer, {
        candidate: reached,
        path: found.path,
        stoppedBy: found.stoppedBy,
        simHours: found.simHours,
    });
    if (signal.aborted || found.stoppedBy === 'stopped') return finish('stopped');

    // One verify per different build
    const builds = [base];
    const indexOf = (build) => {
        if (!build) return -1;
        const id = JSON.stringify(build);
        const at = builds.findIndex((other) => JSON.stringify(other) === id);
        return at >= 0 ? at : builds.push(build) - 1;
    };
    const planAt = indexOf(plan);
    const searchAt = indexOf(reached);
    onProgress?.({ stage: 'verify' });
    answer.verifyHours += builds.length * seeds * hours;
    const results = await verifyBuilds({ builds, metricsOf, objective, seeds, hours, firstSeed });
    if (signal.aborted) return finish('stopped');
    const worn = results[0];
    if (!worn) return finish('unmeasured');
    const planned = planAt > 0 ? results[planAt] : null;
    const best = searchAt > 0 ? results[searchAt] : null;

    const figure = (result, build, price) =>
        result
            ? {
                  figure: average(result.figures),
                  deaths: result.deaths,
                  cost: priceOf(build, price),
                  running: result.running,
                  runningUnpriced: result.runningUnpriced,
              }
            : null;
    answer.figures = {
        worn: figure(worn, base),
        plan: planAt === 0 ? figure(worn, base) : figure(planned, plan),
        search: figure(best, reached),
    };

    // The search's build has to be confirmed over the better of what is worn and today's plan
    const rival = planned && average(planned.figures) > average(worn.figures) ? planned : worn;
    let result = worn;
    if (best && searchAt !== planAt && confirmedOver(best, rival)) {
        result = best;
        answer.shown = 'search';
        answer.ending = 'better';
        answer.build = structuredClone(reached);
    } else if (
        planned &&
        provenBetter(planned.figures, worn.figures, searchLimits.minGain ?? BUILD_SEARCH_LIMITS.minGain)
    ) {
        // Today's plan only where it, too, is proven over what is worn. This is the one test it has had: a plan the
        // search dropped, or never started from, was not put through the core's verdict, so it meets the same bound
        result = planned;
        answer.shown = 'plan';
        answer.ending = 'plan';
        answer.build = structuredClone(plan);
    } else if (found.stoppedBy === 'no-moves' && !plan) {
        answer.ending = 'no-moves';
    } else if (found.stoppedBy === 'unmeasured' && !reached) {
        answer.ending = 'unmeasured';
    }

    const judged = (shownResult) => {
        answer.diesMore = shownResult.deaths > worn.deaths;
        answer.unpricedDrops = shownResult.unpriced;
        answer.estimatedCosts = newlyEstimatedCosts(worn.metrics, shownResult.metrics);
    };
    judged(result);
    if (!extraMoves.length) return { ...answer };

    // The answer above is complete and stays unless the build found now is confirmed over it, whatever goes wrong
    const settled = { ...answer };
    try {
        onProgress?.({ stage: 'extras' });
        const more = await extraSearch({
            start: answer.build,
            moves: extraMoves,
            guess: guess ? (build) => guess(build, objective) : undefined,
            measure,
            costOf: extraCostOf,
            budget,
            limits: {
                hours: Math.floor(searchLimits.hours * EXTRAS_SHARE),
                // Clear of the search's seeds and of the verify's
                seed: (searchLimits.seed ?? 1) + 2 * VERIFY_SEED_OFFSET,
                minGain: searchLimits.minGain,
            },
            signal,
        });
        answer.simHours += more.simHours;
        settled.simHours = answer.simHours;
        answer.extras = {
            leftOut: more.leftOut,
            stopped: more.stopped || signal.aborted,
            untried: more.untried || '',
        };
        if (answer.extras.stopped || !more.path.length) return { ...answer };

        onProgress?.({ stage: 'confirm' });
        // Checked as it will be shown: which empty slot a talisman was found in changes nothing
        const chosen = settleTalismans(more.build, base, params.gameData);
        answer.verifyHours += seeds * hours;
        const [next] = await verifyBuilds({ builds: [chosen], metricsOf, objective, seeds, hours, firstSeed });
        if (signal.aborted) {
            answer.extras.stopped = true;
            return { ...answer };
        }
        // Over the build shown, and over today's plan where that is what the verify measured higher
        if (!next || ![result, result === worn ? rival : result].every((other) => confirmedOver(next, other))) {
            return { ...answer };
        }
        const found2 = figure(next, chosen, extraCostOf);
        judged(next);
        answer.path = [...(answer.shown === 'search' ? answer.path : []), ...more.path];
        answer.shown = 'search';
        answer.ending = 'better';
        answer.build = structuredClone(chosen);
        answer.candidate = structuredClone(chosen);
        answer.figures = { ...answer.figures, search: found2 };
    } catch (error) {
        console.error('[BuildSearch] Trying talismans and belts failed:', error);
        return { ...settled, extras: { leftOut: 0, stopped: signal.aborted, untried: 'failed' } };
    }
    return { ...answer };
}
