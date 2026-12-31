/**
 * Talisman reroll luck
 *
 * The solver's answer is an average. This plays the solved strategy out from the talisman as it is, many times, with
 * real rolls (types drawn without replacement by weight, grades from the measured curve, Focus, Mutation, Exchange
 * and Attunement as the solver models them), each move chosen by `advise` exactly as the panel would, and keeps what
 * each run spent. The spread of those spends is the luck range: half of players finish within the median, nine in
 * ten within the 90th percentile.
 *
 * It draws from the same model as the solver (the lumped junk types, Focus drawing line by line in grade order), so
 * its mean must agree with the solver's expected value; a test holds that on several targets. Where the model cannot
 * be followed (a clamped grade range, a core with no price, a state the solution does not know) the result says why
 * and no range is shown.
 *
 * A seeded generator (the same inputs always give the same runs), run as a generator that yields every few hundred
 * moves so a UI can spread it over frames, and bounded in runs, moves per run and moves in all.
 */

import { advise, focusLabels, gradeOdds, MEASURED_ODDS, REROLL_MODES } from './talisman-reroll-solver.js';
import { coinCost } from './talisman-orb-weights.js';

/** Runs to play (fewer if the move budget runs out first, never fewer than {@link MIN_LUCK_RUNS}) */
export const LUCK_RUNS = 600;
/** Fewest finished runs a range may rest on */
export const MIN_LUCK_RUNS = 200;
/** Moves in one run before it is called capped (a reroll counts as one move, its keep-or-discard as another) */
export const MAX_RUN_MOVES = 20000;
/** Moves across every run: the bound on the whole simulation */
export const MAX_TOTAL_MOVES = 1000000;
/** More than this share of capped runs and the range is left out: its top would rest on runs that never finished */
export const MAX_CAPPED_SHARE = 0.02;
/** Moves between yields */
const YIELD_EVERY = 256;

/**
 * A small seeded generator (mulberry32).
 * @param {number} seed
 * @returns {function(): number} Uniform in [0, 1)
 */
export function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * A 32-bit seed from text (FNV-1a), so the same cache key always plays the same runs.
 * @param {string} text
 * @returns {number}
 */
export function seedFrom(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

/** Index of the entry a uniform draw lands on, over weights that need not sum to one */
function pickIndex(rng, weights, total) {
    let r = rng() * total;
    for (let i = 0; i < weights.length; i++) {
        r -= weights[i];
        if (r < 0) return i;
    }
    return weights.length - 1;
}

/**
 * The rolls of one solved problem: how each orb turns lines into new lines.
 * @param {Object} problem - A solution's problem (`wanted`, `junkWeight`, `junkCount`, `G`, `maxGrade`, `focusMult`)
 * @param {function(): number} rng
 * @param {{next: number}} junk - Counter that names new junk lines (a junk type is lumped, so its name is made up)
 */
function makeRoller(problem, rng, junk) {
    const { wanted, junkWeight, junkCount, G, maxGrade, focusMult } = problem;
    const avgJunk = junkCount > 0 ? junkWeight / junkCount : 0;
    const labelOf = (hrid) => wanted.findIndex((w) => w.hrid === hrid) + 1;
    const gradeTables = new Map();
    const drawGrade = (cap) => {
        if (!gradeTables.has(cap)) {
            const clamped = new Array(G).fill(0);
            gradeOdds(cap).forEach((p, i) => {
                clamped[Math.min(i, G - 1)] += p;
            });
            gradeTables.set(cap, clamped);
        }
        const odds = gradeTables.get(cap);
        return (
            pickIndex(
                rng,
                odds,
                odds.reduce((a, b) => a + b, 0)
            ) + 1
        );
    };
    /** One line's type, drawn without replacement among the types not held (`held`: labels; `junkUsed`: junk lines) */
    const drawType = (held, junkUsed, focus) => {
        const labels = [];
        const weights = [];
        for (let j = 1; j <= wanted.length; j++) {
            if (held.has(j)) continue;
            const w = wanted[j - 1];
            labels.push(j);
            weights.push(w.weight * (focus && w.focusable && focus.has(j) ? focusMult : 1));
        }
        if (junkCount - junkUsed > 0) {
            const weight = Math.max(0, junkWeight - junkUsed * avgJunk);
            if (weight > 0) {
                labels.push(0);
                weights.push(weight);
            }
        }
        const total = weights.reduce((a, b) => a + b, 0);
        if (!(total > 0)) return null;
        return labels[pickIndex(rng, weights, total)];
    };
    const hridFor = (label) => (label > 0 ? wanted[label - 1].hrid : `__junk_${junk.next++}`);
    /** `count` new lines on top of `kept` lines: grades from `gradeOf(i)`, types without replacement */
    const draw = (kept, count, gradeOf, focus = null) => {
        const held = new Set();
        let junkUsed = 0;
        for (const line of kept) {
            const label = labelOf(line.hrid);
            if (label > 0) held.add(label);
            else junkUsed++;
        }
        const fresh = [];
        for (let i = 0; i < count; i++) {
            const label = drawType(held, junkUsed, focus);
            if (label === null) return null;
            if (label > 0) held.add(label);
            else junkUsed++;
            fresh.push({ hrid: hridFor(label), grade: gradeOf(i) });
        }
        return fresh;
    };
    return {
        labelOf,
        draw,
        drawGrade,
        /**
         * The lines after one roll of an orb (the locked line is untouched), or null when the draw cannot be made.
         * @returns {Array<{hrid: string, grade: number}>|null}
         */
        roll(orb, lines, lockedHrid) {
            const locked = lockedHrid ? lines.find((l) => l.hrid === lockedHrid) || null : null;
            const unlocked = lines.filter((l) => l !== locked);
            const withLock = (fresh) => (fresh ? [...(locked ? [locked] : []), ...fresh] : null);
            if (orb.mode === REROLL_MODES.full) {
                return withLock(draw(locked ? [locked] : [], unlocked.length, () => drawGrade(orb.cap)));
            }
            if (orb.mode === REROLL_MODES.typesOnly) {
                // Grades are kept and handed out in grade order as the types are drawn
                const grades = unlocked.map((l) => l.grade).sort((a, b) => a - b);
                const lockLabel = locked ? labelOf(locked.hrid) : -1;
                const focus = focusLabels(problem, lockLabel, locked ? locked.grade : 0, orb.requiredOnly);
                return withLock(draw(locked ? [locked] : [], unlocked.length, (i) => grades[i], focus));
            }
            if (orb.mode === REROLL_MODES.randomLines) {
                const take = Math.max(1, orb.lineCount);
                if (unlocked.length < take) return null;
                const order = unlocked.map((_, i) => i);
                for (let i = order.length - 1; i > 0; i--) {
                    const j = Math.floor(rng() * (i + 1));
                    [order[i], order[j]] = [order[j], order[i]];
                }
                const gone = new Set(order.slice(0, take));
                const kept = unlocked.filter((_, i) => !gone.has(i));
                const base = locked ? [locked, ...kept] : kept;
                const fresh = draw(base, take, () => drawGrade(orb.cap));
                return fresh ? [...base, ...fresh] : null;
            }
            if (orb.mode === REROLL_MODES.permute) {
                // Never the starting order, as in the solver: drawn again until a line has moved
                const order = unlocked.map((_, i) => i);
                if (order.length < 2) return null;
                do {
                    for (let i = order.length - 1; i > 0; i--) {
                        const j = Math.floor(rng() * (i + 1));
                        [order[i], order[j]] = [order[j], order[i]];
                    }
                } while (order.every((from, i) => from === i));
                return [
                    ...(locked ? [locked] : []),
                    ...unlocked.map((l, i) => ({ hrid: l.hrid, grade: unlocked[order[i]].grade })),
                ];
            }
            if (orb.mode === REROLL_MODES.gradeShift) {
                const same = Math.max(0, 1 - orb.down - orb.up);
                const shifted = unlocked.map((l) => {
                    const r = rng();
                    let grade = l.grade;
                    if (r < orb.down) grade = Math.max(1, l.grade - 1);
                    else if (r >= orb.down + same) grade = Math.min(G, maxGrade, l.grade + 1);
                    return { hrid: l.hrid, grade };
                });
                return [...(locked ? [locked] : []), ...shifted];
            }
            return null;
        },
    };
}

/**
 * Whether a solution (and every layer it adds lines through) has the full grade range, so the model is exact.
 * @param {Object} solution
 * @returns {boolean}
 */
function unclamped(solution) {
    for (let layer = solution; layer; layer = layer.upper) if (layer.problem.gradeClamped) return false;
    return true;
}

/**
 * Play the solved strategy out from a talisman, many times.
 * @param {Object} params
 * @param {Object} params.solution - From `solve` / `solveSteps`
 * @param {Object} params.talisman - `{modifiers, pendingModifiers?, lockedModifierHrid?}` as the game holds it
 * @param {Array<{hrid: string, minGrade: number}>} params.targets
 * @param {number|null} [params.need]
 * @param {number} [params.seed]
 * @param {number} [params.runs]
 * @param {number} [params.minRuns]
 * @param {number} [params.maxRunMoves]
 * @param {number} [params.maxTotalMoves]
 * @returns {Generator<undefined, {status: 'ok', runs: number, capped: number, weights: Float64Array, hrids: string[],
 *   usage: Float32Array, mean: number}|{status: 'omitted', reason: string}>}
 *   Omitted reasons: clamped, unpricedAdd, unknownState, unreachable, capped, nothingToDo, noRoll
 */
export function* simulateLuck({
    solution,
    talisman,
    targets,
    need = null,
    seed = 1,
    runs = LUCK_RUNS,
    minRuns = MIN_LUCK_RUNS,
    maxRunMoves = MAX_RUN_MOVES,
    maxTotalMoves = MAX_TOTAL_MOVES,
}) {
    if (!solution || !talisman) return { status: 'omitted', reason: 'unknownState' };
    if (!unclamped(solution)) return { status: 'omitted', reason: 'clamped' };
    const rng = seededRandom(seed);
    const junk = { next: 0 };
    const hrids = [];
    const slot = (hrid) => {
        let i = hrids.indexOf(hrid);
        if (i < 0) {
            i = hrids.length;
            hrids.push(hrid);
        }
        return i;
    };
    // Every item a run can spend is known up front, so a run's counts are a fixed-width row
    for (let layer = solution; layer; layer = layer.upper) {
        for (const orb of layer.problem.orbs) slot(orb.hrid);
        if (layer.problem.binding) slot(layer.problem.binding.hrid);
        for (const add of layer.problem.adds || []) slot(add.itemHrid);
    }
    const H = hrids.length;
    const rollers = new Map();
    const rollerFor = (problem) => {
        if (!rollers.has(problem)) rollers.set(problem, makeRoller(problem, rng, junk));
        return rollers.get(problem);
    };
    const rows = [];
    const weights = [];
    let moves = 0;
    let capped = 0;
    let sinceYield = 0;

    for (let run = 0; run < runs && moves < maxTotalMoves; run++) {
        let sol = solution;
        let lines = (talisman.modifiers || []).map((l) => ({ hrid: l.hrid, grade: l.grade }));
        let pending =
            Array.isArray(talisman.pendingModifiers) && talisman.pendingModifiers.length > 0
                ? talisman.pendingModifiers.map((l) => ({ hrid: l.hrid, grade: l.grade }))
                : null;
        let locked = talisman.lockedModifierHrid || '';
        const used = new Float32Array(H);
        let cost = 0;
        let runMoves = 0;
        let done = false;
        while (!done && runMoves < maxRunMoves) {
            runMoves++;
            moves++;
            if (++sinceYield >= YIELD_EVERY) {
                sinceYield = 0;
                yield;
            }
            const advice = advise(
                sol,
                { modifiers: lines, pendingModifiers: pending, lockedModifierHrid: locked },
                targets,
                need
            );
            if (advice.status === 'met') {
                done = true;
            } else if (advice.status === 'accept') {
                lines = pending;
                pending = null;
            } else if (advice.status === 'discard') {
                pending = null;
            } else if (advice.status === 'move') {
                const move = advice.move;
                if (move.kind === 'orb') {
                    const orb = sol.problem.orbs.find(
                        (o) => o.hrid === move.itemHrid && !o.requiredOnly === !move.requiredOnly
                    );
                    if (!orb) return { status: 'omitted', reason: 'unknownState' };
                    const roller = rollerFor(sol.problem);
                    const rolled = roller.roll(orb, lines, locked);
                    if (!rolled) return { status: 'omitted', reason: 'noRoll' };
                    cost += orb.weight;
                    used[slot(orb.hrid)] += 1;
                    pending = rolled;
                } else if (move.kind === 'lock') {
                    const binding = sol.problem.binding;
                    if (!binding) return { status: 'omitted', reason: 'unknownState' };
                    cost += binding.weight;
                    used[slot(binding.hrid)] += 1;
                    locked = move.modifierHrid;
                } else if (move.kind === 'unlock') {
                    locked = '';
                } else if (move.kind === 'add') {
                    const add = sol.add;
                    // A core with no price is never weighed as free: the spend cannot be put on the scale
                    if (!add || !sol.upper || !(add.weight > 0)) return { status: 'omitted', reason: 'unpricedAdd' };
                    const roller = rollerFor(sol.problem);
                    const freshCap = Math.min(sol.problem.maxGrade, MEASURED_ODDS.freshLineGrades.cap);
                    const fresh = roller.draw(lines, 1, () => roller.drawGrade(freshCap));
                    if (!fresh) return { status: 'omitted', reason: 'noRoll' };
                    cost += add.weight;
                    used[slot(add.itemHrid)] += add.count;
                    lines = [...lines, ...fresh];
                    sol = sol.upper;
                } else return { status: 'omitted', reason: 'unknownState' };
            } else {
                return { status: 'omitted', reason: advice.status === 'unreachable' ? 'unreachable' : 'unknownState' };
            }
        }
        if (!done) capped++;
        rows.push(used);
        weights.push(cost);
    }

    const finished = weights.length;
    if (finished < minRuns) return { status: 'omitted', reason: 'capped' };
    if (capped / finished > MAX_CAPPED_SHARE) return { status: 'omitted', reason: 'capped' };
    const usage = new Float32Array(finished * H);
    rows.forEach((row, i) => usage.set(row, i * H));
    const mean = weights.reduce((a, b) => a + b, 0) / finished;
    return { status: 'ok', runs: finished, capped, weights: Float64Array.from(weights), hrids, usage, mean };
}

/** The value at a share of the way through sorted values (the least value with at least that share at or below) */
function quantile(sorted, share) {
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(share * sorted.length) - 1))];
}

/**
 * Half and nine in ten of the runs, in coins when every run's spend has a price, else in reference orbs.
 * @param {Object} luck - An ok result of {@link simulateLuck}
 * @param {Object} [options]
 * @param {Object<string, number>|null} [options.prices] - Coin price per item; coins are used only on the market scale
 * @param {number} [options.referenceWeight] - Weight of the orb the panel counts in
 * @returns {{unit: 'coins'|'equivalents', half: number, nine: number}|null}
 */
export function luckSummary(luck, { prices = null, referenceWeight = 0 } = {}) {
    if (!luck || luck.status !== 'ok' || !(luck.runs > 0)) return null;
    const H = luck.hrids.length;
    if (prices) {
        const coins = new Float64Array(luck.runs);
        let priced = true;
        for (let i = 0; i < luck.runs && priced; i++) {
            const counts = {};
            for (let k = 0; k < H; k++) {
                const n = luck.usage[i * H + k];
                if (n > 0) counts[luck.hrids[k]] = n;
            }
            const total = Object.keys(counts).length === 0 ? 0 : coinCost(counts, prices);
            if (total === null) priced = false;
            else coins[i] = total;
        }
        if (priced) {
            const sorted = Float64Array.from(coins).sort();
            return { unit: 'coins', half: quantile(sorted, 0.5), nine: quantile(sorted, 0.9) };
        }
    }
    if (!(referenceWeight > 0)) return null;
    const sorted = Float64Array.from(luck.weights).sort();
    return {
        unit: 'equivalents',
        half: quantile(sorted, 0.5) / referenceWeight,
        nine: quantile(sorted, 0.9) / referenceWeight,
    };
}
