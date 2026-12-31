/**
 * What a talisman is worth to the build score: the cores to make it plus the average orb spend to roll grades at
 * least as good, whatever its lines are.
 *
 * Types are ignored, so the reroll advisor's solver (utils/talisman-reroll-solver.js, whose targets are line types) is
 * not used; this is the same exact method over the grades alone, with the same measured odds. A state is the unlocked
 * grades as a multiset plus the locked grade, a few hundred in all. Focus and Exchange move only types, so they are no
 * moves here.
 *
 * "At least as good" means the sorted grades, largest first, are each at least the talisman's. A talisman with more
 * lines than that satisfies it too, so the worth is the cheapest way over every line count from the talisman's own up:
 * without that a lone high line would cost more than the same line beside a G1, since extra lines are extra chances.
 */

import { MEASURED_ODDS, REROLL_MODES, gradeOdds } from './talisman-reroll-solver.js';
import { yieldToBrowser } from './yield-to-browser.js';

/** Move graphs by line count and orb rules; a promise, so two askers share one build */
const graphs = new Map();
/** Worths by every input; promises too */
const worths = new Map();
const CACHE_LIMIT = 200;
/** How long the maths may run before the page gets a turn */
const SLICE_MS = 5;

/**
 * Runs step generators in slices. One pacer is shared by everything a score asks, so its short solves add up to a
 * pause too.
 * @returns {{run: function(Generator): Promise<*>}}
 */
export function createPacer() {
    let start = performance.now();
    return {
        async run(steps) {
            for (;;) {
                const step = steps.next();
                if (step.done) return step.value;
                if (performance.now() - start > SLICE_MS) {
                    await yieldToBrowser();
                    start = performance.now();
                }
            }
        },
    };
}

/** A shared promise from `cache`, made once; one that fails is forgotten so the next ask tries again */
function shared(cache, key, make) {
    let promise = cache.get(key);
    if (!promise) {
        promise = make().catch((error) => {
            cache.delete(key);
            throw error;
        });
        cache.set(key, promise);
    }
    return promise;
}

/**
 * A set of grades as one integer: digit g-1, base lines + 1, counts the lines at grade g, so two sets are joined by
 * adding their codes.
 */
const weightsFor = (lines, maxGrade) => Array.from({ length: maxGrade }, (_, i) => (lines + 1) ** i);

/** Every ascending list of `size` grades from 1 to `top` */
function multisets(size, top, from = 1) {
    if (size === 0) return [[]];
    const out = [];
    for (let grade = from; grade <= top; grade++) {
        for (const rest of multisets(size - 1, top, grade)) out.push([grade, ...rest]);
    }
    return out;
}

/** Every way of picking `size` of `length` positions */
function picks(length, size, from = 0) {
    if (size === 0) return [[]];
    const out = [];
    for (let i = from; i <= length - size; i++) {
        for (const rest of picks(length, size - 1, i + 1)) out.push([i, ...rest]);
    }
    return out;
}

/** Chances summed by code in a scratch array, handed back as `{codes, ps}` with the scratch cleared */
function summer(size) {
    const sum = new Float64Array(size);
    const touched = [];
    return {
        add(code, p) {
            if (!(p > 0)) return;
            if (sum[code] === 0) touched.push(code);
            sum[code] += p;
        },
        take() {
            const out = { codes: Int32Array.from(touched), ps: new Float64Array(touched.length) };
            for (let i = 0; i < touched.length; i++) {
                out.ps[i] = sum[touched[i]];
                sum[touched[i]] = 0;
            }
            touched.length = 0;
            return out;
        },
    };
}

/** The joint outcomes of independent draws, each a `{codes, ps}` */
function joined(draws, into) {
    let current = { codes: [0], ps: [1] };
    for (const draw of draws) {
        for (let i = 0; i < current.codes.length; i++) {
            for (let j = 0; j < draw.codes.length; j++) {
                into.add(current.codes[i] + draw.codes[j], current.ps[i] * draw.ps[j]);
            }
        }
        current = into.take();
    }
    return current;
}

/** One line's outcomes from `[grade, chance]` pairs */
const lineDraw = (pairs, weights) => ({
    codes: pairs.map(([grade]) => weights[grade - 1]),
    ps: pairs.map(([, p]) => p),
});

/** `count` new lines under a grade cap */
function freshDraw(count, cap, weights, into) {
    const odds = gradeOdds(cap).map((p, i) => [i + 1, p]);
    return joined(new Array(count).fill(lineDraw(odds, weights)), into);
}

/** What one orb turns a set of unlocked grades into, or null when it cannot be used on them */
function orbOutcomes(input, open, { maxGrade, weights, into, fresh }) {
    const u = open.length;
    if (u < Math.max(1, Number(input?.minUnlockedCount) || 1)) return null;
    const cap = Number(input.gradeCap) > 0 ? Math.min(Number(input.gradeCap), maxGrade) : maxGrade;
    if (input.modeHrid === REROLL_MODES.full) return fresh(u, cap);
    if (input.modeHrid === REROLL_MODES.randomLines) {
        const take = Math.max(1, Number(input.lineCount) || 0);
        if (u < take) return null;
        const rolls = fresh(take, cap);
        const whole = open.reduce((sum, grade) => sum + weights[grade - 1], 0);
        const chosen = picks(u, take);
        for (const pick of chosen) {
            const kept = pick.reduce((code, i) => code - weights[open[i] - 1], whole);
            for (let i = 0; i < rolls.codes.length; i++) into.add(kept + rolls.codes[i], rolls.ps[i] / chosen.length);
        }
        return into.take();
    }
    if (input.modeHrid === REROLL_MODES.gradeShift) {
        const down = Number(input.shiftDownChance) || 0;
        const up = Number(input.shiftUpChance) || 0;
        const lines = open.map((grade) =>
            lineDraw(
                [
                    [Math.max(1, grade - 1), down],
                    [grade, Math.max(0, 1 - down - up)],
                    [Math.min(maxGrade, grade + 1), up],
                ],
                weights
            )
        );
        return joined(lines, into);
    }
    return null;
}

/**
 * The states and moves of a talisman with `n` lines. Prices and targets are applied by the solve. Yields between
 * pieces of work. The moves that can land on state t are `from[i]`, `chances[i]` for i in `starts[t] .. starts[t+1]`.
 */
function* buildGraph(n, rerollInputMap, bindingHrid, maxGrade) {
    const weights = weightsFor(n, maxGrade);
    const size = (n + 1) ** maxGrade;
    const at = new Int16Array(size * (maxGrade + 1));
    const codeOf = (open) => open.reduce((sum, grade) => sum + weights[grade - 1], 0);
    const states = [];
    for (let lock = 0; lock <= maxGrade; lock++) {
        for (const open of multisets(lock ? n - 1 : n, maxGrade)) {
            at[lock * size + codeOf(open)] = states.length;
            states.push({ lock, open, code: codeOf(open) });
        }
    }

    const into = summer(size);
    const rolls = new Map();
    const fresh = (count, cap) => {
        const key = count * 100 + cap;
        if (!rolls.has(key)) rolls.set(key, freshDraw(count, cap, weights, into));
        return rolls.get(key);
    };
    const inputs = Object.entries(rerollInputMap || {});
    const orbs = [...inputs.map(([hrid]) => hrid), ...(bindingHrid ? [bindingHrid] : [])];
    // A roll does not look at the lock, so each set of unlocked grades is worked out once for every lock
    const known = new Map();
    const rollsOf = function* (open, code) {
        let list = known.get(code);
        if (list) return list;
        list = [];
        for (let k = 0; k < inputs.length; k++) {
            const found = orbOutcomes(inputs[k][1], open, { maxGrade, weights, into, fresh });
            if (found) list.push({ orb: k, ...found });
            yield;
        }
        known.set(code, list);
        return list;
    };

    const stateMoves = [];
    let actionCount = 0;
    let total = 0;
    for (const { lock, open, code } of states) {
        const moves = [...(yield* rollsOf(open, code))];
        const to = (nextLock, nextCode, orb) => moves.push({ orb, codes: [nextCode], ps: [1], lock: nextLock });
        // A Binding Orb locks a line (moving any lock already there); unlocking is free (orb -1)
        if (bindingHrid) {
            for (const grade of new Set(open)) {
                const rest = code - weights[grade - 1] + (lock ? weights[lock - 1] : 0);
                to(grade, rest, orbs.length - 1);
            }
        }
        if (lock) to(0, code + weights[lock - 1], -1);
        stateMoves.push(moves);
        actionCount += moves.length;
        for (const move of moves) total += move.codes.length;
    }
    yield;

    const actionState = new Int16Array(actionCount);
    const actionOrb = new Int8Array(actionCount);
    const targets = new Int16Array(total);
    const actions = new Int16Array(total);
    const ps = new Float64Array(total);
    const starts = new Int32Array(states.length + 1);
    let a = 0;
    let e = 0;
    for (let state = 0; state < states.length; state++) {
        for (const move of stateMoves[state]) {
            actionState[a] = state;
            actionOrb[a] = move.orb;
            const base = (move.lock ?? states[state].lock) * size;
            for (let i = 0; i < move.codes.length; i++) {
                const t = at[base + move.codes[i]];
                targets[e] = t;
                actions[e] = a;
                ps[e++] = move.ps[i];
                starts[t + 1]++;
            }
            a++;
        }
        if (state % 32 === 31) yield;
    }
    for (let t = 0; t < states.length; t++) starts[t + 1] += starts[t];
    const filled = starts.slice();
    const from = new Int16Array(total);
    const chances = new Float64Array(total);
    for (let i = 0; i < total; i++) {
        const slot = filled[targets[i]]++;
        from[slot] = actions[i];
        chances[slot] = ps[i];
        if (i % 20000 === 19999) yield;
    }
    return { states, at, size, weights, orbs, actionState, actionOrb, starts, from, chances };
}

/**
 * The expected orb spend from every state to one that meets the target: exact, in increasing order of value. Keeping
 * the old grades after a worse roll makes each roll a self-loop, solved in closed form over the better states.
 * @returns {Generator<undefined, Float64Array>} Infinity where no priced move reaches the target
 */
function* solve(graph, target, orbPrices) {
    const { states, orbs, actionState, actionOrb, starts, from, chances } = graph;
    const value = new Float64Array(states.length).fill(Infinity);
    states.forEach(({ lock, open }, s) => {
        const held = (lock ? [...open, lock] : [...open]).sort((a, b) => b - a);
        if (target.every((grade, i) => held[i] >= grade)) value[s] = 0;
    });
    const costs = orbs.map((hrid) => orbPrices[hrid]);
    const fixed = new Uint8Array(states.length);
    const chance = new Float64Array(actionState.length);
    const spend = new Float64Array(actionState.length);
    for (let done = 1; ; done++) {
        let t = -1;
        for (let s = 0; s < states.length; s++) {
            if (!fixed[s] && value[s] < Infinity && (t < 0 || value[s] < value[t])) t = s;
        }
        if (t < 0) return value;
        fixed[t] = 1;
        for (let i = starts[t]; i < starts[t + 1]; i++) {
            const a = from[i];
            const state = actionState[a];
            if (fixed[state]) continue;
            const cost = actionOrb[a] < 0 ? 0 : costs[actionOrb[a]];
            if (!(cost >= 0)) continue;
            chance[a] += chances[i];
            spend[a] += chances[i] * value[t];
            const q = (cost + spend[a]) / chance[a];
            if (q < value[state]) value[state] = q;
        }
        if (done % 32 === 0) yield;
    }
}

/**
 * Expected orb coins from a freshly made `n`-line talisman to the target.
 * @returns {Promise<number>} Infinity when some start cannot get there
 */
async function expectedOrbs(n, target, { rerollInputMap, bindingHrid, maxGrade, orbPrices }, pacer) {
    // A new talisman already holds at least G1 everywhere, so those lines ask for nothing
    if (target.every((grade) => grade <= 1)) return 0;
    const key = `${n}|${maxGrade}|${bindingHrid}|${JSON.stringify(rerollInputMap)}`;
    const graph = await shared(graphs, key, () => pacer.run(buildGraph(n, rerollInputMap, bindingHrid, maxGrade)));
    const value = await pacer.run(solve(graph, target, orbPrices));
    const cap = Math.min(maxGrade, MEASURED_ODDS.freshLineGrades.cap);
    const starts = freshDraw(n, cap, graph.weights, summer(graph.size));
    let total = 0;
    // The unlocked states come first, so a code alone finds its start
    for (let i = 0; i < starts.codes.length; i++) total += starts.ps[i] * value[graph.at[starts.codes[i]]];
    return total;
}

/**
 * The worth of one talisman in coins.
 *
 * @param {Object} input
 * @param {number[]} input.grades - Its lines' grades, in any order
 * @param {Object<number, {cost: number, complete: boolean}>} input.coreCosts - Coins of the cores that make an
 *   n-line talisman, by n; `complete` false when a core has no full price
 * @param {Object<string, number>} input.orbPrices - Coins per orb; an orb left out is not used
 * @param {Object} input.rerollInputMap - `talismanInfo.rerollInputMap`
 * @param {string} [input.bindingHrid] - The lock orb
 * @param {number} [input.maxGrade]
 * @param {number} [input.maxLines]
 * @param {{run: Function}} [input.pacer] - From {@link createPacer}, shared across one score's talismans
 * @returns {Promise<{cost: number, incomplete: boolean}>} `incomplete`: no priced way to these grades (or cores without a
 *   price), so `cost` is what the cores are known to cost and no more
 */
export async function talismanWorth({
    grades,
    coreCosts,
    orbPrices,
    rerollInputMap,
    bindingHrid = '',
    maxGrade = 6,
    maxLines = 4,
    pacer = createPacer(),
}) {
    const target = (grades || [])
        .map((grade) => Math.min(maxGrade, Math.max(1, Math.floor(grade) || 1)))
        .sort((a, b) => b - a)
        .slice(0, maxLines);
    const n = Math.max(1, target.length);
    const key = JSON.stringify([target, maxGrade, maxLines, bindingHrid, rerollInputMap, orbPrices, coreCosts]);
    if (worths.size >= CACHE_LIMIT && !worths.has(key)) worths.clear();
    return shared(worths, key, async () => {
        let best = Infinity;
        for (let lines = n; lines <= maxLines; lines++) {
            const cores = coreCosts?.[lines];
            if (!cores?.complete || cores.cost >= best) continue;
            const rules = { rerollInputMap, bindingHrid, maxGrade, orbPrices };
            best = Math.min(best, cores.cost + (await expectedOrbs(lines, target, rules, pacer)));
        }
        return best < Infinity
            ? { cost: best, incomplete: false }
            : { cost: coreCosts?.[n]?.cost || 0, incomplete: true };
    });
}
