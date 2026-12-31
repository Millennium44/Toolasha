/**
 * Talisman orb costs for the line ranking
 *
 * Expected orb spend to reach a target (up to ten lines, each with a minimum grade), from the reroll advisor's exact
 * solver (utils/talisman-reroll-solver.js), on the same orb scale (utils/talisman-orb-weights.js):
 *
 * - From a fresh talisman: created, then lines added with cores up to the full count, then rerolled. Lines from
 *   creation and cores were measured (MEASURED_ODDS.freshLineGrades): G1-G3 only, the Reforging curve cut at G3,
 *   whatever the core; types by weight, never repeated. The cores themselves are not priced: they are the same for
 *   every target, and listed apart.
 * - From a talisman the player owns: the solver's own advice for its current lines (a pending roll included).
 *
 * A solve's cost depends only on the line count and the multiset of wanted (draw weight, focusable, minimum grade):
 * every weight-1 line looks the same to the solver, and so does every special line. Solves are cached on that
 * shape and handed to a target with other hrids by renaming the wanted slots, so a whole ranking needs a handful.
 *
 * Solves run in a Web Worker when the caller hands one in (`remote`, see talisman-orb-worker.js), so a Budget set's
 * solves cost the page nothing; without one (or once it fails) they run here in time slices (`solveSteps`), yield to
 * the page between slices, and stop on the abort signal. Both paths price a solution through `costFromSolution`.
 */

import { MEASURED_ODDS, buildProblem, advise, gradeOdds, isFocusable, solveSteps } from './talisman-reroll-solver.js';

/** Time one slice of a solve may take before the page gets a turn */
const SLICE_MS = 14;

let yieldChannel = null;
/**
 * Give the page a turn: a MessageChannel macrotask, which nested timers' 4 ms clamp does not delay (a setTimeout(0)
 * chain left a third of the wall time idle). Falls back to setTimeout where there is no MessageChannel.
 * @returns {Promise<void>}
 */
function macrotaskYield() {
    if (typeof MessageChannel === 'undefined') return new Promise((resolve) => setTimeout(resolve, 0));
    if (!yieldChannel) {
        const channel = new MessageChannel();
        const waiting = [];
        channel.port1.onmessage = () => waiting.shift()?.();
        yieldChannel = { port: channel.port2, waiting };
    }
    return new Promise((resolve) => {
        yieldChannel.waiting.push(resolve);
        yieldChannel.port.postMessage(null);
    });
}

/** The orb a cost is counted in: a full reroll at the top grade (Reforging), else the first full-reroll orb */
const FULL_MODE = '/talisman_reroll_modes/full';

/**
 * The orb costs are counted in, and its weight.
 * @param {Object} info - talismanInfo
 * @param {Object<string, number>} weights
 * @returns {{hrid: string, weight: number}|null}
 */
export function referenceOrb(info, weights) {
    const entries = Object.entries(info?.rerollInputMap || {}).filter(([hrid]) => weights?.[hrid] > 0);
    const maxGrade = Number(info?.maxGrade) || 6;
    const pick =
        entries.find(([hrid]) => hrid === '/items/reforging_orb') ||
        entries.find(([, input]) => input?.modeHrid === FULL_MODE && Number(input.gradeCap) >= maxGrade) ||
        entries.find(([, input]) => input?.modeHrid === FULL_MODE) ||
        entries[0];
    return pick ? { hrid: pick[0], weight: weights[pick[0]] } : null;
}

/**
 * What a fresh talisman costs in cores, from `talismanInfo` (create, then one add per extra line).
 * @param {Object} info
 * @param {number} lines
 * @returns {Object<string, number>} Core item hrid to count
 */
export function freshCores(info, lines) {
    const cores = {};
    const add = (hrid, count) => {
        if (hrid && count > 0) cores[hrid] = (cores[hrid] || 0) + count;
    };
    add(info?.createInputItemHrid, 1);
    for (let line = 2; line <= lines; line++) {
        const input = info?.addModifierInputMap?.[line] ?? info?.addModifierInputMap?.[String(line)];
        add(input?.itemHrid, Number(input?.count) || 0);
    }
    return cores;
}

/**
 * A target's solve shape: what the solver's cost depends on.
 * @param {number} n - Lines on the talisman
 * @param {Array<{hrid: string, minGrade: number}>} targets
 * @param {Object} modifierDetailMap
 * @returns {{key: string, sorted: Array<{hrid: string, minGrade: number}>}}
 */
export function solveShape(n, targets, modifierDetailMap) {
    const tag = (t) => {
        const detail = modifierDetailMap?.[t.hrid];
        return `${Number(detail?.weight) || 0}/${isFocusable(detail) ? 1 : 0}/${Math.floor(t.minGrade)}`;
    };
    const sorted = [...targets].sort((a, b) => tag(a).localeCompare(tag(b)) || a.hrid.localeCompare(b.hrid));
    return { key: `${n}|${sorted.map(tag).join(',')}`, sorted };
}

/**
 * A cached solution renamed to other hrids of the same shape (the wanted slots line up by the shape's order).
 * @param {Object} solution
 * @param {Array<{hrid: string, minGrade: number}>} sorted - The target in shape order
 * @returns {Object}
 */
export function renamed(solution, sorted) {
    const wanted = solution.problem.wanted.map((w, i) => ({ ...w, hrid: sorted[i].hrid }));
    return { ...solution, problem: { ...solution.problem, wanted } };
}

/**
 * Expected cost from a fresh talisman: the solver's value averaged over the talisman's first lines: types by weight
 * without replacement (junk types lumped as the solver lumps them), grades by the measured creation-and-core curve
 * (G1-G3 only, see MEASURED_ODDS.freshLineGrades).
 * @param {Object} solution
 * @returns {{value: number, counts: Object<string, number>, mass: number, metAtStart: number}} value is Infinity
 *   when some start cannot reach the target
 */
export function freshTalismanCost(solution) {
    const { n, wanted, junkWeight, junkCount, maxGrade } = solution.problem;
    const avgJunk = junkCount > 0 ? junkWeight / junkCount : 0;
    // Creation and cores roll at most G3: the Reforging curve cut there (measured, 396 lines)
    const odds = gradeOdds(Math.min(maxGrade, MEASURED_ODDS.freshLineGrades.cap));
    // Label multisets first (the draw order does not matter to the state), each with its probability
    const labelSets = new Map();
    const draw = (labels, used, junk, p) => {
        if (labels.length === n) {
            const key = [...labels].sort((a, b) => a - b).join(',');
            labelSets.set(key, (labelSets.get(key) || 0) + p);
            return;
        }
        const junkLeft = junkCount > junk ? Math.max(0, junkWeight - junk * avgJunk) : 0;
        let remaining = junkLeft;
        wanted.forEach((w, i) => {
            if (!(used & (1 << (i + 1)))) remaining += w.weight;
        });
        if (!(remaining > 0)) return;
        wanted.forEach((w, i) => {
            const bit = 1 << (i + 1);
            if (!(used & bit)) draw([...labels, i + 1], used | bit, junk, (p * w.weight) / remaining);
        });
        if (junkLeft > 0) draw([...labels, 0], used, junk + 1, (p * junkLeft) / remaining);
    };
    draw([], 0, 0, 1);

    const K = solution.orbHrids.length;
    const acc = { value: 0, mass: 0, met: 0, totals: new Array(K).fill(0) };
    const grades = (labels, i, codes, q) => {
        if (i === labels.length) {
            const index = solution.indexOf(-1, codes);
            const v = index === undefined ? Infinity : solution.V[index];
            acc.mass += q;
            if (v === 0) acc.met += q;
            acc.value += v === 0 ? 0 : q * v;
            if (Number.isFinite(v)) for (let k = 0; k < K; k++) acc.totals[k] += q * solution.E[index * K + k];
            return;
        }
        odds.forEach((o, g) => grades(labels, i + 1, [...codes, solution.codeOf(labels[i], g + 1)], q * o));
    };
    for (const [key, p] of labelSets) grades(key.split(',').map(Number), 0, [], p);
    const { value, mass, met, totals } = acc;
    const counts = {};
    solution.orbHrids.forEach((hrid, k) => {
        // One orb can stand in the list twice (Focus with two choices of types)
        if (hrid && totals[k] > 1e-9) counts[hrid] = (counts[hrid] || 0) + totals[k] / (mass || 1);
    });
    // `metAtStart`: the chance the talisman's first lines already meet the target
    return { value: mass > 0 ? value / mass : Infinity, counts, mass, metAtStart: mass > 0 ? met / mass : 0 };
}

/**
 * The solver's own limits on a solution, as plain fields (they cross the worker boundary as they are).
 * @param {Object} solution
 * @returns {{gradeClamped: boolean, clampGrade: number, mutationLeftOut: boolean}}
 */
export function solutionLimitFields(solution) {
    return {
        gradeClamped: Boolean(solution?.problem?.gradeClamped),
        clampGrade: Number(solution?.problem?.G) || 0,
        mutationLeftOut: solution?.mutationUsed === false,
    };
}

/**
 * What a solved shape costs one request: from a fresh talisman, or from an owned talisman's lines. The one pricing
 * step both the in-page path and the worker run, so they cannot disagree.
 * @param {'fresh'|'owned'} op
 * @param {Object} solution - Already renamed to the request's hrids
 * @param {Object} [request]
 * @param {Object} [request.talisman] - The owned talisman (`owned` only)
 * @param {Array<{hrid: string, minGrade: number}>} [request.targets]
 * @returns {{value: number, counts: Object<string, number>, status?: string, limitFields: Object}|null} Null when
 *   the owned talisman's advice has no finite value
 */
export function costFromSolution(op, solution, { talisman, targets } = {}) {
    const limitFields = solutionLimitFields(solution);
    if (op === 'owned') {
        const advice = advise(solution, talisman, targets);
        if (!Number.isFinite(advice?.value)) return null;
        return { value: advice.value, counts: advice.counts || {}, status: advice.status, limitFields };
    }
    const { value, counts } = freshTalismanCost(solution);
    return { value, counts, limitFields };
}

/** Marks a shape whose solution the worker holds (the page keeps no copy) */
const HELD_REMOTELY = Symbol('heldRemotely');

/**
 * Solves on one orb scale, cached by shape, sliced and cancellable.
 */
export class OrbCostSolver {
    /**
     * @param {Object} params
     * @param {Object} params.info - talismanInfo
     * @param {Object} params.modifierDetailMap
     * @param {{weights: Object, prices: Object, scale: string}} params.scale - From `orbWeights`
     * @param {Function} [params.abortSignal]
     * @param {Function} [params.yieldNow]
     * @param {Function} [params.now]
     * @param {number} [params.maxSolves] - Most distinct solves this solver will run
     * @param {Object|null} [params.remote] - A worker to solve in (`createOrbCostWorker`); null solves here
     */
    constructor({ info, modifierDetailMap, scale, abortSignal, yieldNow, now, maxSolves = 40, remote = null }) {
        this.info = info;
        this.modifierDetailMap = modifierDetailMap;
        this.scale = scale;
        this.reference = referenceOrb(info, scale?.weights);
        this.abortSignal = abortSignal || (() => false);
        this.yieldNow = yieldNow || macrotaskYield;
        this.now = now || (() => Date.now());
        this.maxSolves = maxSolves;
        this.cache = new Map();
        this.solves = 0;
        this.cancelled = false;
        this.limited = false;
        /** Called as each new solve starts: `(solves, maxSolves)`, for a progress line */
        this.onSolve = null;
        /** The worker this solver solves in, or null to solve in the page */
        this.remote = null;
        if (remote) this._attachRemote(remote);
    }

    /**
     * Solve in a worker from now on. Its solutions live there; when it goes (idle, failed) the shapes it held are
     * forgotten here too, so the next request solves again (and counts as a solve) rather than reading a gone cache.
     * @param {Object} remote
     * @private
     */
    _attachRemote(remote) {
        this.remote = remote;
        remote.onReset = () => this._forgetRemote();
        remote.init?.({
            info: this.info,
            modifierDetailMap: this.modifierDetailMap,
            weights: this.scale?.weights || null,
        });
    }

    /** Forget the shapes the worker held. @private */
    _forgetRemote() {
        for (const [key, value] of this.cache) if (value === HELD_REMOTELY) this.cache.delete(key);
    }

    /** Stop the worker, if any; the solver goes on solving in the page */
    dispose() {
        const remote = this.remote;
        this.remote = null;
        this._forgetRemote();
        if (remote) {
            remote.onReset = null;
            remote.dispose?.();
        }
    }

    /**
     * Whether a new shape may be solved now, counting it when it may: the stop test, the solve limit and the
     * progress hook, as a cache miss takes them on either path.
     * @returns {boolean}
     * @private
     */
    _startSolve() {
        if (this.stopped()) return false;
        if (this.solves >= this.maxSolves) {
            this.limited = true;
            return false;
        }
        this.solves++;
        this.onSolve?.(this.solves, this.maxSolves);
        return true;
    }

    /**
     * A request's cost: from the worker when there is one, else from a solve here.
     * @param {'fresh'|'owned'} op
     * @param {string} typeHrid
     * @param {number} n
     * @param {Array<{hrid: string, minGrade: number}>} targets
     * @param {Object} [talisman] - The owned talisman (`owned` only)
     * @returns {Promise<Object|null>} `costFromSolution`'s answer, or null (cancelled, limited, nothing to solve)
     * @private
     */
    async _cost(op, typeHrid, n, targets, talisman) {
        if (this.remote) {
            const { key } = solveShape(n, targets, this.modifierDetailMap);
            const fullKey = `${typeHrid}|${key}`;
            const cached = this.cache.get(fullKey);
            if (cached === null) return null;
            const solving = cached === undefined;
            if (solving && !this._startSolve()) return null;
            const reply = await this.remote.request(
                {
                    op,
                    typeHrid,
                    n,
                    targets,
                    talisman: talisman
                        ? {
                              talismanTypeHrid: talisman.talismanTypeHrid,
                              modifiers: talisman.modifiers,
                              pendingModifiers: talisman.pendingModifiers,
                              lockedModifierHrid: talisman.lockedModifierHrid,
                          }
                        : null,
                },
                // Read for a shape already solved too: Stop must end a request whose worker has gone quiet (every
                // caller reads `stopped()` after each cost, so an answer lost to Stop changes nothing it shows)
                () => this.stopped()
            );
            if (reply && !reply.error) {
                if (reply.cancelled) return null;
                this.cache.set(fullKey, reply.unsolvable ? null : HELD_REMOTELY);
                return reply.result ?? null;
            }
            // The worker failed (blocked, crashed, gone): solve here from now on, this request included
            console.warn('[TalismanOrbCosts] Orb worker failed; solving in the page:', reply?.error);
            this.dispose();
            // The solve below counts this request again
            if (solving) this.solves--;
        }
        const solution = await this.solutionFor(typeHrid, n, targets);
        if (!solution) return null;
        return costFromSolution(op, solution, { talisman, targets });
    }

    /** @returns {boolean} */
    stopped() {
        if (this.abortSignal()) this.cancelled = true;
        return this.cancelled;
    }

    /**
     * The solution for a target on an n-line talisman, or null (cancelled, over the solve limit, nothing to solve).
     * @param {string} typeHrid
     * @param {number} n
     * @param {Array<{hrid: string, minGrade: number}>} targets
     * @returns {Promise<Object|null>}
     */
    async solutionFor(typeHrid, n, targets) {
        const { key, sorted } = solveShape(n, targets, this.modifierDetailMap);
        const fullKey = `${typeHrid}|${key}`;
        if (!this.cache.has(fullKey)) {
            if (!this._startSolve()) return null;
            const built = buildProblem({
                talismanTypeHrid: typeHrid,
                lineCount: n,
                targets: sorted,
                info: this.info,
                modifierDetailMap: this.modifierDetailMap,
                weights: this.scale?.weights,
            });
            if (built.status !== 'ok') {
                this.cache.set(fullKey, null);
            } else {
                const runner = solveSteps(built.problem);
                let step = runner.next();
                let sliceStart = this.now();
                while (!step.done) {
                    if (this.now() - sliceStart > SLICE_MS) {
                        await this.yieldNow();
                        if (this.stopped()) return null;
                        sliceStart = this.now();
                    }
                    step = runner.next();
                }
                this.cache.set(fullKey, step.value);
            }
        }
        const solution = this.cache.get(fullKey);
        return solution ? renamed(solution, sorted) : null;
    }

    /**
     * The solver's own limits on a solution, as the reroll advisor states them: grades clamped below the top (an
     * Attunement step down from a clamped line is taken from the clamp, pessimistic) and Mutation left out of a large
     * state space. Either one makes the cost an upper bound.
     * @param {Object} solution
     * @returns {{limits: {gradeClamped: boolean, clampGrade: number, mutationLeftOut: boolean}, upperBound: boolean}}
     */
    limitsOf(solution) {
        return this._limits(solutionLimitFields(solution));
    }

    /**
     * @param {{gradeClamped: boolean, clampGrade: number, mutationLeftOut: boolean}} fields
     * @returns {{limits: Object, upperBound: boolean}}
     * @private
     */
    _limits(fields) {
        const limits = {
            gradeClamped: Boolean(fields?.gradeClamped),
            clampGrade: Number(fields?.clampGrade) || 0,
            mutationLeftOut: Boolean(fields?.mutationLeftOut),
        };
        return { limits, upperBound: limits.gradeClamped || limits.mutationLeftOut };
    }

    /** Weighted value in reference orbs */
    inOrbs(value) {
        return this.reference?.weight > 0 ? value / this.reference.weight : value;
    }

    /**
     * Expected cost of a target from a fresh talisman with the full line count.
     * @returns {Promise<{orbs: number, counts: Object, assumedFresh: true}|null>}
     */
    async freshCost(typeHrid, targets) {
        const n = Number(this.info?.maxModifierCount) || 4;
        const cost = await this._cost('fresh', typeHrid, n, targets);
        if (!cost || !Number.isFinite(cost.value)) return null;
        return { orbs: this.inOrbs(cost.value), counts: cost.counts, fresh: true, ...this._limits(cost.limitFields) };
    }

    /**
     * Expected cost of a target from an owned talisman's current lines.
     * @returns {Promise<{orbs: number, counts: Object, status: string}|null>}
     */
    async ownedCost(talisman, targets) {
        const n = (talisman?.modifiers || []).length;
        if (n === 0 || targets.length > n) return null;
        const cost = await this._cost('owned', talisman.talismanTypeHrid, n, targets, talisman);
        if (!cost) return null;
        return {
            orbs: this.inOrbs(cost.value),
            counts: cost.counts,
            status: cost.status,
            ...this._limits(cost.limitFields),
        };
    }
}
