/**
 * Talisman reroll solver
 *
 * Given a talisman and a target (a pool of up to six wanted lines, each a modifier type and a minimum grade, and
 * how many of them are needed: all by default, or any K), finds the strategy that reaches the target for the least
 * expected orb spend, and how many of each orb it uses on average.
 *
 * METHOD — exact dynamic program over a compressed state, solved in increasing order of value (Dijkstra-style).
 *
 * Goal: at least `need` of the wanted slots hold a line at or above their minimum grade (every slot when need is the
 * pool size), and every slot marked required is among them. The state space is the same for every need and every
 * required set; only which states are absorbing changes.
 *
 * State: the talisman's lines as a multiset, each line reduced to (label, grade): its label is the wanted slot
 * whose type it carries, or "junk" for any other type, and its grade, clamped to G. G is the game's top grade
 * whenever the state space fits under CLAMP_STATE_LIMIT, so the model is exact; only a large target clamps lower
 * (never below its highest minimum + 0..2). The locked line, if any, is kept apart. Junk lines are
 * interchangeable, but their grades are kept, because Focus, Exchange and Attunement can turn a junk line's grade
 * into a wanted one.
 *
 * Moves: every orb in `talismanInfo.rerollInputMap` by its mode (full / types_only / random_lines / permute /
 * grade_shift), a Binding Orb lock on any unlocked line (replacing the old lock), and a free unlock. After every
 * reroll the player keeps the better of the old and the new lines, so a reroll never makes things worse. That makes
 * every reroll a self-loop, which is solved in closed form instead of iterated:
 *
 *     V_a(s) = (c_a + Σ_{s' better than s} p(s') V(s')) / P(better)
 *
 * and, because a state only ever moves to states of lower value, every value can be fixed in increasing order,
 * like Dijkstra's shortest paths. A full reroll's outcome distribution depends only on the locked line, and a
 * Focus reroll's only on the locked line and the unlocked grades, so those are computed once per group and shared
 * by every member state. A second pass in the same order counts how many of each orb the chosen policy spends.
 *
 * LIMITS (stated in the advisor's help text where a player would care):
 *  - When G is below the top grade, grades above G are treated as G, and an Attunement step down from a clamped
 *    line is taken from G (pessimistic). With cheap Attunement this can overstate the cost a lot (measured: 186% on
 *    a two-line G3 target at G = 3), which is why G stays at the top grade whenever the state count allows, and a
 *    clamped result says so.
 *  - Types are drawn without replacement (a talisman never holds one type twice: the game keys rows and the lock by
 *    the modifier hrid). Junk types are lumped: each junk line already on the talisman removes the average junk
 *    weight from the pool rather than its own type's weight.
 *  - Focus draws types line by line in grade order; the server's draw order is unknown.
 *  - Exchange is a uniform random permutation of the unlocked grades that is never the one it started from (see
 *    `exchangeRolls` in MEASURED_ODDS). Lines of equal grade can still trade places, so a roll may look unchanged.
 *  - Adding lines with talisman cores is planned only on request (`addLine`): one layer per line count, the full
 *    count solved first, each lower count then offered an add into the layer above (a chance node over the new line,
 *    drawn as creation and cores draw it). An add is offered from every state, a locked one included: the game adds a
 *    line while one is locked and keeps the lock (checked live 2026-11-20). A core with no price is never weighed as free: its add is not a move, and advice reports what it
 *    would save, or that it is required. A layer over MAX_STATES, and every layer above it, is left out (`addLeftOut`).
 *  - Mutation (random_lines) fans out widely; a target whose state space is larger than MUTATION_STATE_LIMIT is
 *    solved without it, and the result says so.
 *
 * The probabilities the client does not carry (grade odds of full rerolls) are in MEASURED_ODDS below.
 */

/**
 * Odds measured live on the test server. Not in the client: the server rolls them.
 * Every figure is a share of lines, with the sample size it came from.
 */
export const MEASURED_ODDS = Object.freeze({
    /** Reforging Orb (full reroll, cap G6), 322 rolls / 1,288 lines, 2026-11-12 (character 32030, talisman 3080) */
    fullRerollGrades: Object.freeze({
        odds: Object.freeze([0.51, 0.239, 0.141, 0.068, 0.03, 0.012]),
        lines: 1288,
    }),
    /**
     * Reshaping Orb (full reroll, cap G4), 200 rolls / 800 lines: 52.4 / 24.9 / 15.1 / 7.6 — the curve above cut at
     * G4 and renormalized (53.2 / 24.9 / 14.7 / 7.1), so a cap is modeled as truncate-and-renormalize.
     */
    cappedCheck: Object.freeze({ odds: Object.freeze([0.524, 0.249, 0.151, 0.076]), lines: 800 }),
    /** Mutation Orb, 150 rolls: exactly two lines change each roll; new grades 53 / 23 / 13 / 7 / 3 / 0.7 */
    mutationCheck: Object.freeze({ odds: Object.freeze([0.53, 0.23, 0.13, 0.07, 0.03, 0.007]), lines: 300 }),
    /** Types: P(type) = weight / Σ weights over the talisman type's pool, checked on 2,088 full-reroll lines */
    typeOddsLines: 2088,
    /** Attunement: 81 rolls on G3/G1 lines (G3: 69% down / 19% same / 12% up), consistent with the data's 65/20/15 */
    attunementRolls: 81,
    /** Focus ×5, 100 rolls focused on Armor: Armor in 33% of rolls (36.9% predicted at ×5), every grade kept */
    focusRolls: 100,
    /**
     * Exchange Orb, 335 rolls, 2026-12-18 (character 32030): the starting order never came back, where a plain shuffle
     * of four lines returns it 1 time in 24 and of two lines every other time (15 rolls with one of three lines
     * locked: 15 swaps). The 23 other orders of four lines are even (280 rolls, chi-square 25.2 on 22). On a
     * G2/G2/G3/G2 talisman the grades looked unchanged in 12 of 40 (equal lines had traded places), so only the order
     * is ruled out, not an equal-looking result.
     */
    exchangeRolls: 335,
    /**
     * Lines a talisman gets from creation and from cores (lines 2, 3 and 4), 2026-11-13 (character 32030): 99 combat
     * talismans, 396 lines. Never above G3 (about 44 would have been G4-G6 on the Reforging curve): G1 57.1 / G2 27.5
     * / G3 15.4, the Reforging curve cut at G3 and renormalized (57.3 / 26.9 / 15.8). The same for every source:
     * create 51.5 / 32.3 / 16.2, 5 Basic cores 63.6 / 22.2 / 14.1, an Advanced core 58.6 / 28.3 / 13.1, an Expert core
     * 54.5 / 27.3 / 18.2. Types never repeat on one talisman; Specials 5 of 396 (1.3%, data weight 1.15%).
     */
    freshLineGrades: Object.freeze({
        cap: 3,
        odds: Object.freeze([0.571, 0.275, 0.154]),
        lines: 396,
        talismans: 99,
        bySource: Object.freeze({
            create: Object.freeze([0.515, 0.323, 0.162]),
            basicCores: Object.freeze([0.636, 0.222, 0.141]),
            advancedCore: Object.freeze([0.586, 0.283, 0.131]),
            expertCore: Object.freeze([0.545, 0.273, 0.182]),
        }),
    }),
    /**
     * Binding Orb, 2026-11-13 (character 32030): a lock costs one Binding Orb; locking another line while one is
     * locked costs one more and moves the lock; unlocking is free. The lock and unlock edges below model exactly that.
     */
    bindingChecked: true,
});

/** Above this many states the solver leaves Mutation out (its outcome fan-out is the expensive part) */
export const MUTATION_STATE_LIMIT = 25000;

/**
 * The most wanted lines a target may hold. States grow fast with the pool (n = 4, G = 6: 4 lines 59,958 states,
 * 5 lines 140,442, 6 lines 289,290; measured solves of about 3 s, 7 s and 14 s, run in slices so the page stays
 * live). The keep-mask is an Int8 bit set with one bit per wanted slot, which holds six (bits 1..6; a seventh would
 * set the sign bit).
 */
export const MAX_WANTED_LINES = 6;

/**
 * The most states a solve may have. Measured (n = 4): 289,290 states (6 lines, G6) peaked at 1.13 GB of heap while it
 * ran (19 MB kept afterwards), which a browser tab on Firefox should not be asked for. 140,442 (5 lines, G6) is
 * allowed. Past it grades cannot be clamped honestly (a line wanted at G6 needs G6), so the target is refused.
 */
export const MAX_STATES = 150000;

/** The largest state space solved at the game's top grade; above it grades are clamped lower */
export const CLAMP_STATE_LIMIT = 40000;

/** Heap-loop work (edges relaxed) between yields: about a millisecond or two, so a slice stays short */
const WORK_PER_SLICE = 8000;

/** Per-state loops yield every 128 states: each state can cost a fixed-point solve, so 2048 ran to 100 ms or more */
const STATE_YIELD_MASK = 127;

/** Enumeration and allocation yield every 1024 states: a state costs microseconds there */
const ENUMERATE_YIELD_MASK = 1023;

/** `count` empty arrays, yielding now and then (one allocation of a few hundred thousand held the thread for ~100 ms) */
function* emptyLists(count) {
    const lists = new Array(count);
    for (let i = 0; i < count; i++) {
        lists[i] = [];
        if ((i & ENUMERATE_YIELD_MASK) === ENUMERATE_YIELD_MASK) yield;
    }
    return lists;
}

/**
 * The states a solve would have: the grade levels clamp lower while the space is over {@link CLAMP_STATE_LIMIT}, never
 * below the highest minimum grade.
 * @param {number} n - Lines on the talisman
 * @param {number} m - Wanted slots
 * @param {number} highestMin - Highest minimum grade among them
 * @param {number} maxGrade
 * @returns {{G: number, states: number}}
 */
export function effectiveStates(n, m, highestMin, maxGrade) {
    let G = maxGrade;
    while (G > highestMin && countStates(n, m, G) > CLAMP_STATE_LIMIT) G--;
    return { G, states: countStates(n, m, G) };
}

/**
 * The wanted slots (1-based labels) a Focus reroll can usefully boost from a state with this locked line. A focused
 * reroll redraws the type of every unlocked line (grades kept), so a held unlocked line can be lost and never counts:
 * only the locked line survives it. A slot is left out when it is the locked line's own, or when it is optional and the
 * locked line is itself a satisfied optional line that already fills the optional part of K (K less the required
 * lines is at most one): no optional type can then advance the goal. If that leaves nothing to boost, the unpruned
 * set stands (see below).
 * @param {Object} problem
 * @param {number} lockLabel - Wanted slot of the locked line, 0 for a junk line, -1 for no lock
 * @param {number} lockGrade
 * @returns {Set<number>}
 */
export function focusLabels(problem, lockLabel, lockGrade) {
    const { wanted } = problem;
    const need = problem.need ?? wanted.length;
    const requiredCount = wanted.filter((w) => w.required).length;
    const optionalFilled =
        lockLabel > 0 &&
        !wanted[lockLabel - 1].required &&
        lockGrade >= wanted[lockLabel - 1].minGrade &&
        need - requiredCount <= 1;
    const labels = new Set();
    const fallback = new Set();
    wanted.forEach((w, i) => {
        if (!w.focusable || i + 1 === lockLabel) return;
        fallback.add(i + 1);
        if (optionalFilled && !w.required) return;
        labels.add(i + 1);
    });
    // The pruned set is used only when it is not empty. A required line that cannot be focused (a Special) still
    // changes with a Focus reroll, which redraws the types of the unlocked lines, so a Focus on the optional picks
    // stays legal (and may be the cheapest move): the solver values these same picks and advise emits them.
    // Chosen over valuing both sets per state: no extra states or nodes.
    return labels.size > 0 ? labels : fallback;
}

function choose(n, k) {
    if (k < 0 || k > n) return 0;
    let result = 1;
    for (let i = 1; i <= k; i++) result = (result * (n - k + i)) / i;
    return result;
}

/** Multisets of size u from `kinds` kinds */
function multichoose(kinds, u) {
    return u < 0 ? 0 : choose(kinds + u - 1, u);
}

/**
 * How many states a problem has: line multisets with distinct wanted labels, times the lock choices.
 * @param {number} n - Lines
 * @param {number} m - Wanted slots
 * @param {number} G - Grade levels
 * @returns {number}
 */
export function countStates(n, m, G) {
    const lines = (u, wanted) => {
        let total = 0;
        for (let k = 0; k <= Math.min(u, wanted); k++) total += choose(wanted, k) * G ** k * multichoose(G, u - k);
        return total;
    };
    return lines(n, m) + G * lines(n - 1, m) + m * G * lines(n - 1, m - 1);
}

const MODES = {
    full: '/talisman_reroll_modes/full',
    typesOnly: '/talisman_reroll_modes/types_only',
    randomLines: '/talisman_reroll_modes/random_lines',
    gradeShift: '/talisman_reroll_modes/grade_shift',
    permute: '/talisman_reroll_modes/permute',
};

const SPECIAL_GROUP = '/talisman_modifier_groups/special';

/**
 * The weight a focused type is multiplied by. One place, so a measured figure can replace the data's.
 * @param {Object} info - talismanInfo
 * @returns {number}
 */
export function focusMultiplier(info) {
    const weight = Number(info?.focusWeight);
    return weight > 0 ? weight : 5;
}

/**
 * Whether a modifier can be picked for focus. The client blocks Special-group modifiers (the "unique" ✦ lines);
 * the detail map carries no separate unique flag.
 * @param {Object} detail - talismanModifierDetailMap entry
 * @returns {boolean}
 */
export function isFocusable(detail) {
    return !!detail && detail.groupHrid !== SPECIAL_GROUP;
}

/**
 * Grade odds of a full or mutation reroll under a cap: the measured curve truncated at the cap and renormalized.
 * @param {number} cap - Highest grade the orb can roll
 * @returns {number[]} odds[g-1] for g = 1..cap
 */
export function gradeOdds(cap) {
    const base = MEASURED_ODDS.fullRerollGrades.odds;
    const top = Math.max(1, Math.min(base.length, Math.floor(cap) || base.length));
    const slice = base.slice(0, top);
    const total = slice.reduce((sum, p) => sum + p, 0);
    return slice.map((p) => p / total);
}

/**
 * A target's pool without blanks or repeats, and how many of its lines are needed. A type listed twice counts once
 * (the first entry's minimum grade stands: a talisman never holds a type twice) and is required when any copy of it
 * is. An entry marked `required: true` must be satisfied whatever else is; the rest count toward `need` only.
 * `need` is all of the pool unless a whole number from 1 up says otherwise, never more than the pool and never
 * fewer than the required lines (a K below the required count is raised to it).
 * @param {Array<{hrid: string, minGrade: number, required?: boolean}>} targets
 * @param {number|null} [need]
 * @returns {{pool: Array<{hrid: string, minGrade: number, required?: boolean}>, need: number, requiredCount: number}}
 *   need is 0 for an empty pool. Only a required entry carries `required` (true) in the returned pool.
 */
export function normalizeTarget(targets, need) {
    const pool = [];
    const at = new Map();
    for (const t of targets || []) {
        if (!t || !t.hrid) continue;
        const wants = t.required === true;
        if (at.has(t.hrid)) {
            const i = at.get(t.hrid);
            if (wants && pool[i].required !== true) pool[i] = { ...pool[i], required: true };
            continue;
        }
        at.set(t.hrid, pool.length);
        if (wants) pool.push(t);
        else if ('required' in t) pool.push({ hrid: t.hrid, minGrade: t.minGrade });
        else pool.push(t);
    }
    const requiredCount = pool.filter((t) => t.required === true).length;
    const asked = Math.floor(Number(need));
    return {
        pool,
        need: pool.length === 0 ? 0 : Math.min(pool.length, Math.max(requiredCount, asked >= 1 ? asked : pool.length)),
        requiredCount,
    };
}

/**
 * Turn game data and a target into a solver problem, or say why there is nothing to solve.
 * @param {Object} input
 * @param {string} input.talismanTypeHrid
 * @param {number} input.lineCount - Lines on the talisman now
 * @param {Array<{hrid: string, minGrade: number}>} input.targets - The pool of wanted lines
 * @param {number|null} [input.need] - How many of the pool are needed (default: all of it)
 * @param {Object} input.info - talismanInfo
 * @param {Object} input.modifierDetailMap - talismanModifierDetailMap
 * @param {Object<string, number>} input.weights - Cost weight per orb item hrid (one scale for all)
 * @param {{coreWeights?: Object<string, number>}|null} [input.addLine] - Opt in to planning lines added with cores
 *   (see {@link addLinePlan}): the cost weight per core item hrid, on the orbs' scale. A core with no weight here is
 *   unpriced: its add is never weighed against orbs (never as free), only suggested. Left out: today's solve.
 * @returns {{status: 'ok', problem: Object}|{status: string, reason?: string, hrid?: string}}
 */
export function buildProblem({
    talismanTypeHrid,
    lineCount,
    targets,
    need: needInput,
    info,
    modifierDetailMap,
    weights,
    addLine = null,
}) {
    if (!info || !modifierDetailMap) return { status: 'noData' };
    const n = Math.floor(lineCount) || 0;
    if (n <= 0) return { status: 'empty' };
    const normalized = normalizeTarget(targets, needInput);
    const { need } = normalized;
    // When the required lines already fill K, an optional line can never help: leave it out of the solve (it would
    // otherwise raise its draw weight, join the Focus picks and inflate the cost). The target the player set is
    // untouched; only the problem is built from the required lines.
    const wantedList =
        need > 0 && need <= normalized.requiredCount
            ? normalized.pool.filter((t) => t.required === true)
            : normalized.pool;
    if (wantedList.length === 0) return { status: 'noTarget' };
    const maxGrade = Number(info.maxGrade) || 6;

    // A line that can never count (not on this talisman type, a grade above the cap) is left out of the solve; the
    // target is unreachable only when fewer than `need` lines remain
    const rollable = [];
    let firstFailure = null;
    for (const target of wantedList) {
        const detail = modifierDetailMap[target.hrid];
        const grade = Math.floor(target.minGrade);
        let reason = null;
        if (!detail || detail.talismanTypeHrid !== talismanTypeHrid || !(Number(detail.weight) > 0)) {
            reason = 'notInPool';
        } else if (!(grade >= 1) || grade > maxGrade) {
            reason = 'gradeAboveCap';
        }
        if (reason && target.required === true) {
            // A required line that can never count makes the whole target unreachable, whatever K says
            return { status: 'impossible', reason: 'requiredNotRollable', cause: reason, hrid: target.hrid };
        }
        if (reason) firstFailure = firstFailure || { reason, hrid: target.hrid };
        else rollable.push(target);
    }
    if (rollable.length > MAX_WANTED_LINES) {
        return { status: 'impossible', reason: 'poolTooLarge', rollable: rollable.length, max: MAX_WANTED_LINES };
    }
    if (rollable.length < need) {
        // Every line needed: the first line that cannot count is named. Any K: say how many can
        return need === wantedList.length
            ? { status: 'impossible', ...firstFailure }
            : { status: 'impossible', reason: 'tooFewRollable', rollable: rollable.length, need };
    }
    // Lines the cores can add, each a layer above this one (the opt-in only)
    const plan = addLine ? addLinePlan(info, n, addLine.coreWeights) : [];
    // Unpriced adds past the last priced one matter only up to the line count the target needs (or one line up, for
    // the suggestion): no layer is solved above that
    const lastPriced = plan.reduce((last, a, i) => (a.weight > 0 ? i : last), -1);
    const adds = plan.slice(0, Math.max(lastPriced + 1, 1, need - n));
    if (need > n + adds.length) return { status: 'impossible', reason: 'needsMoreLines', need };
    const seen = new Set(rollable.map((t) => t.hrid));

    const pool = Object.values(modifierDetailMap).filter(
        (d) => d && d.talismanTypeHrid === talismanTypeHrid && Number(d.weight) > 0
    );
    const wanted = rollable.map((t) => {
        const detail = modifierDetailMap[t.hrid];
        return {
            hrid: t.hrid,
            minGrade: Math.floor(t.minGrade),
            weight: Number(detail.weight) || 0,
            focusable: isFocusable(detail),
            ...(t.required === true ? { required: true } : {}),
        };
    });
    const junkTypes = pool.filter((d) => !seen.has(d.hrid));
    const junkWeight = junkTypes.reduce((sum, d) => sum + Number(d.weight), 0);

    const orbs = [];
    for (const [hrid, input] of Object.entries(info.rerollInputMap || {})) {
        const weight = Number(weights?.[hrid]);
        if (!(weight > 0)) continue;
        if (!Object.values(MODES).includes(input?.modeHrid)) continue;
        orbs.push({
            hrid,
            mode: input.modeHrid,
            cap: Number(input.gradeCap) > 0 ? Math.min(Number(input.gradeCap), maxGrade) : maxGrade,
            lineCount: Number(input.lineCount) || 0,
            minUnlocked: Math.max(1, Number(input.minUnlockedCount) || 1),
            down: Number(input.shiftDownChance) || 0,
            up: Number(input.shiftUpChance) || 0,
            weight,
        });
    }
    orbs.sort((a, b) => a.hrid.localeCompare(b.hrid));
    const bindingHrid = info.lockInputItemHrid || '';
    const bindingWeight = Number(weights?.[bindingHrid]);
    const binding = bindingHrid && bindingWeight > 0 ? { hrid: bindingHrid, weight: bindingWeight } : null;
    if (orbs.length === 0) return { status: 'noOrbs' };

    // The top grade when it fits; otherwise the smallest clamp at or above the highest minimum that does
    const highestMin = Math.max(...wanted.map((w) => w.minGrade));
    const { G: gradeLevels, states } = effectiveStates(n, wanted.length, highestMin, maxGrade);
    if (states > MAX_STATES) {
        return { status: 'impossible', reason: 'tooManyStates', rollable: wanted.length, states, max: MAX_STATES };
    }

    const problem = {
        n,
        m: wanted.length,
        need,
        G: gradeLevels,
        gradeClamped: gradeLevels < maxGrade,
        maxGrade,
        wanted,
        junkWeight,
        junkCount: junkTypes.length,
        orbs,
        binding,
        focusMult: focusMultiplier(info),
    };
    if (adds.length === 0) return { status: 'ok', problem };

    // One layer per line count above this one, each with its own grade clamp (as a solve at that count would have).
    // A layer over MAX_STATES and every layer above it are left out: the lines below are planned without that add.
    const layers = [];
    for (let k = 1; k <= adds.length; k++) {
        const layer = effectiveStates(n + k, wanted.length, highestMin, maxGrade);
        if (layer.states > MAX_STATES) break;
        layers.push({ n: n + k, G: layer.G, gradeClamped: layer.G < maxGrade, states: layer.states });
    }
    const kept = adds.slice(0, layers.length);
    const addLeftOut = layers.length < adds.length;
    if (need > n + kept.length) {
        // The talisman's own line count fits; a line count the target needs added does not
        return { status: 'impossible', reason: 'addsTooMany', rollable: wanted.length, need, max: MAX_STATES };
    }
    if (kept.length === 0) return { status: 'ok', problem: { ...problem, addLeftOut } };
    return {
        status: 'ok',
        problem: {
            ...problem,
            adds: kept,
            layers,
            coreHrids: [...new Set(kept.map((a) => a.itemHrid))],
            ...(addLeftOut ? { addLeftOut } : {}),
        },
    };
}

/**
 * The lines a talisman with `n` lines can still take from cores, from `talismanInfo` (`addModifierInputMap` keyed by
 * the line being added, `maxModifierCount` the most lines). A line whose cost is missing stops the plan there.
 * @param {Object} info - talismanInfo
 * @param {number} n - Lines now
 * @param {Object<string, number>} [coreWeights] - Cost weight per core item hrid
 * @returns {Array<{line: number, itemHrid: string, count: number, weight: number|null}>} weight is null when the core
 *   has no weight (unpriced: never weighed as free)
 */
export function addLinePlan(info, n, coreWeights) {
    const maxLines = Number(info?.maxModifierCount) || 4;
    const adds = [];
    for (let line = n + 1; line <= maxLines; line++) {
        const input = info?.addModifierInputMap?.[line] ?? info?.addModifierInputMap?.[String(line)];
        const count = Number(input?.count);
        if (!input?.itemHrid || !(count > 0)) break;
        const unit = Number(coreWeights?.[input.itemHrid]);
        adds.push({ line, itemHrid: input.itemHrid, count, weight: unit > 0 ? unit * count : null });
    }
    return adds;
}

/** A small indexed binary min-heap with decrease-key */
class IndexedHeap {
    constructor(capacity) {
        this.keys = new Float64Array(capacity).fill(Infinity);
        this.pos = new Int32Array(capacity).fill(-1);
        this.heap = [];
    }

    get size() {
        return this.heap.length;
    }

    /** Insert or lower an item's key (a higher key is ignored) */
    push(id, key) {
        if (this.pos[id] === -1) {
            this.keys[id] = key;
            this.heap.push(id);
            this.pos[id] = this.heap.length - 1;
            this.up(this.heap.length - 1);
        } else if (this.pos[id] >= 0 && key < this.keys[id]) {
            this.keys[id] = key;
            this.up(this.pos[id]);
        }
    }

    /** Remove and return the item with the smallest key; it can never be pushed again */
    pop() {
        const top = this.heap[0];
        const last = this.heap.pop();
        if (this.heap.length > 0) {
            this.heap[0] = last;
            this.pos[last] = 0;
            this.down(0);
        }
        this.pos[top] = -2;
        return top;
    }

    up(i) {
        const { heap, keys, pos } = this;
        const id = heap[i];
        const key = keys[id];
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (keys[heap[parent]] <= key) break;
            heap[i] = heap[parent];
            pos[heap[i]] = i;
            i = parent;
        }
        heap[i] = id;
        pos[id] = i;
    }

    down(i) {
        const { heap, keys, pos } = this;
        const length = heap.length;
        const id = heap[i];
        const key = keys[id];
        for (;;) {
            let child = 2 * i + 1;
            if (child >= length) break;
            if (child + 1 < length && keys[heap[child + 1]] < keys[heap[child]]) child++;
            if (keys[heap[child]] >= key) break;
            heap[i] = heap[child];
            pos[heap[i]] = i;
            i = child;
        }
        heap[i] = id;
        pos[id] = i;
    }
}

function insertSorted(codes, code) {
    const out = codes.slice();
    let i = out.length;
    out.push(code);
    while (i > 0 && out[i - 1] > code) {
        out[i] = out[i - 1];
        i--;
    }
    out[i] = code;
    return out;
}

function removeAt(codes, index) {
    return codes.slice(0, index).concat(codes.slice(index + 1));
}

function combinations(length, k) {
    const out = [];
    const pick = [];
    const rec = (start) => {
        if (pick.length === k) {
            out.push(pick.slice());
            return;
        }
        for (let i = start; i < length; i++) {
            pick.push(i);
            rec(i + 1);
            pick.pop();
        }
    };
    rec(0);
    return out;
}

function permutations(items) {
    if (items.length <= 1) return [items.slice()];
    const out = [];
    items.forEach((item, i) => {
        for (const rest of permutations(removeAt(items, i))) out.push([item, ...rest]);
    });
    return out;
}

/**
 * Solve a problem: the value (expected weighted orb spend to the target) and best move of every state, and the
 * expected count of each orb under that policy.
 * @param {Object} problem - From buildProblem
 * @param {Object} [options]
 * @param {boolean} [options.mutation=true] - Consider Mutation (left out anyway above MUTATION_STATE_LIMIT)
 * @returns {Object} solution
 */
export function solve(problem, options = {}) {
    const runner = solveSteps(problem, options);
    let step = runner.next();
    while (!step.done) step = runner.next();
    return step.value;
}

/**
 * The solver as a generator that yields now and then, so a UI can spread the work over frames.
 * @param {Object} problem
 * @param {Object} [options]
 * @returns {Generator<undefined, Object>}
 */
export function* solveSteps(problem, options = {}) {
    if (!(problem.adds?.length > 0)) return yield* solveLayer(problem, options, null);
    // Lines only ever increase: the full line count first, then each count below with an add into the layer above,
    // whose values are final by then
    const top = problem.n + problem.adds.length;
    let upper = null;
    for (let lines = top; lines >= problem.n; lines--) {
        const layer = lines === problem.n ? problem : { ...problem, ...problem.layers[lines - problem.n - 1] };
        upper = yield* solveLayer({ ...layer, n: lines }, options, upper);
    }
    return upper;
}

/**
 * One line count's solve. With `upper` (the solution one line up), every state (lock kept) may also add the next line
 * with cores: a chance node with no self-loop (the new line is always kept), valued core weight + Σ p·V_up(s'), the
 * line drawn as creation and cores draw it (G1-G3, see MEASURED_ODDS.freshLineGrades; type by weight among the types
 * not held). An unpriced add is never offered as a move; its value without the cores is kept for advice.
 * @param {Object} problem - A layer of the problem: `n` is this layer's line count
 * @param {Object} options
 * @param {Object|null} upper
 * @returns {Generator<undefined, Object>}
 */
function* solveLayer(problem, options, upper) {
    const { n, m, G, wanted, junkWeight, junkCount, orbs, binding, focusMult } = problem;
    const need = problem.need ?? m;
    const C = (m + 1) * G;
    const codeOf = (label, grade) => label * G + (Math.min(Math.max(grade, 1), G) - 1);
    const labelOf = (code) => Math.floor(code / G);
    const gradeOf = (code) => (code % G) + 1;
    const avgJunk = junkCount > 0 ? junkWeight / junkCount : 0;
    const keyOf = (lock, codes) => {
        // The length leads, so a lock-free state never shares a key with a locked one a line shorter
        let key = codes.length * (C + 1) + lock + 1;
        for (const code of codes) key = key * (C + 1) + code + 1;
        return key;
    };

    // ---- Enumerate states ----
    const stateIndex = new Map();
    const stLock = [];
    const stCodes = [];
    const addState = (lock, codes) => {
        stateIndex.set(keyOf(lock, codes), stLock.length);
        stLock.push(lock);
        stCodes.push(codes);
    };
    const wantedMaskOf = (codes, lock) => {
        let mask = 0;
        for (const code of lock >= 0 ? [...codes, lock] : codes) {
            const label = labelOf(code);
            if (label > 0) mask |= 1 << label;
        }
        return mask;
    };
    // A generator, yielding every few thousand states, so a big state space never holds the thread for long
    const enumerate = function* (lock, length, start, codes, mask) {
        if (codes.length === length) {
            addState(lock, codes);
            if ((stLock.length & ENUMERATE_YIELD_MASK) === 0) yield;
            return;
        }
        for (let code = start; code < C; code++) {
            const label = labelOf(code);
            if (label > 0 && mask & (1 << label)) continue;
            yield* enumerate(lock, length, code, [...codes, code], label > 0 ? mask | (1 << label) : mask);
        }
    };
    yield* enumerate(-1, n, 0, [], 0);
    for (let lock = 0; lock < C; lock++) {
        const label = labelOf(lock);
        yield* enumerate(lock, n - 1, 0, [], label > 0 ? 1 << label : 0);
    }
    const S = stLock.length;
    const useMutation = options.mutation !== false && S <= (options.mutationStateLimit ?? MUTATION_STATE_LIMIT);
    yield;

    const isGoal = (s) => {
        const lock = stLock[s];
        const all = lock >= 0 ? [...stCodes[s], lock] : stCodes[s];
        let met = 0;
        for (let j = 1; j <= m; j++) {
            if (all.some((code) => labelOf(code) === j && gradeOf(code) >= wanted[j - 1].minGrade)) met++;
            // A required line that is missing fails the goal whatever else is present
            else if (wanted[j - 1].required) return false;
        }
        return met >= need;
    };

    // ---- Type draws ----
    const labelOptions = (mask, junkUsed, focus) => {
        const options = [];
        let total = 0;
        for (let j = 1; j <= m; j++) {
            if (mask & (1 << j)) continue;
            const w = wanted[j - 1];
            const weight = w.weight * (focus && w.focusable && focus.has(j) ? focusMult : 1);
            options.push([j, weight]);
            total += weight;
        }
        if (junkCount - junkUsed > 0) {
            const weight = Math.max(0, junkWeight - junkUsed * avgJunk);
            if (weight > 0) {
                options.push([0, weight]);
                total += weight;
            }
        }
        return total > 0 ? options.map(([label, weight]) => [label, weight / total]) : [];
    };
    const gradeDists = new Map();
    const gradeDist = (cap) => {
        if (!gradeDists.has(cap)) {
            const clamped = new Array(G).fill(0);
            gradeOdds(cap).forEach((p, i) => {
                clamped[Math.min(i, G - 1)] += p;
            });
            gradeDists.set(
                cap,
                clamped.map((p, i) => [i + 1, p]).filter(([, p]) => p > 0)
            );
        }
        return gradeDists.get(cap);
    };
    /**
     * New lines: `count` lines drawn without replacement. `grades` fixes each line's grade (Focus); otherwise
     * grades come from `cap`'s distribution. Returns sorted code lists with their probability.
     */
    const drawLines = function* (count, keptMask, keptJunk, { cap = 0, grades = null, focus = false }) {
        let current = new Map([['', { codes: [], mask: keptMask, junk: keptJunk, p: 1 }]]);
        for (let i = 0; i < count; i++) {
            const next = new Map();
            let seen = 0;
            for (const entry of current.values()) {
                // The biggest draws (a full reroll of every line) are tens of thousands of outcomes: yield inside
                if (++seen % 128 === 0) yield;
                const lineGrades = grades ? [[grades[i], 1]] : gradeDist(cap);
                for (const [label, pl] of labelOptions(entry.mask, entry.junk, focus)) {
                    for (const [grade, pg] of lineGrades) {
                        const codes = insertSorted(entry.codes, codeOf(label, grade));
                        const key = codes.join(',');
                        const found = next.get(key);
                        if (found) found.p += entry.p * pl * pg;
                        else
                            next.set(key, {
                                codes,
                                mask: label > 0 ? entry.mask | (1 << label) : entry.mask,
                                junk: label > 0 ? entry.junk : entry.junk + 1,
                                p: entry.p * pl * pg,
                            });
                    }
                }
            }
            current = next;
        }
        return [...current.values()];
    };

    // ---- Moves ----
    // nodes: reroll actions with an outcome list. kind 0 = group (members share the value), 1 = one state,
    // 2 = a mutation part (kept lines K), combined per state.
    const nodes = [];
    const rev = yield* emptyLists(S);
    const addNode = function* (kind, orb, outcomes, extra) {
        const id = nodes.length;
        const out = [];
        const node = { kind, orb, cost: orb >= 0 ? orbs[orb].weight : 0, N: 0, D: 0, done: false, out, ...extra };
        nodes.push(node);
        let seen = 0;
        for (const { codes, lock, p } of outcomes) {
            if (++seen % 2048 === 0) yield;
            const s = stateIndex.get(keyOf(lock, codes));
            if (s === undefined || !(p > 0)) continue;
            rev[s].push(id, p);
            out.push(s, p);
        }
        return id;
    };
    // The states of each lock choice, in one pass (a scan per lock would be C passes over every state)
    const membersByLock = new Map();
    for (let s = 0; s < S; s++) {
        if ((s & ENUMERATE_YIELD_MASK) === ENUMERATE_YIELD_MASK) yield;
        const lock = stLock[s];
        if (!membersByLock.has(lock)) membersByLock.set(lock, []);
        membersByLock.get(lock).push(s);
    }
    const lockMask = (lock) => (lock >= 0 && labelOf(lock) > 0 ? 1 << labelOf(lock) : 0);
    const lockJunk = (lock) => (lock >= 0 && labelOf(lock) === 0 ? 1 : 0);

    const groupOfState = yield* emptyLists(S);
    const singleNodes = yield* emptyLists(S);
    const mutationParts = yield* emptyLists(S);
    const mutationNodes = new Map();

    for (let o = 0; o < orbs.length; o++) {
        const orb = orbs[o];
        yield;
        if (orb.mode === MODES.full) {
            for (let lock = -1; lock < C; lock++) {
                const u = lock >= 0 ? n - 1 : n;
                if (u < orb.minUnlocked) continue;
                const members = membersByLock.get(lock);
                if (!members || members.length === 0) continue;
                if (lock >= 0) yield;
                const draws = yield* drawLines(u, lockMask(lock), lockJunk(lock), { cap: orb.cap });
                const id = yield* addNode(
                    0,
                    o,
                    draws.map((d) => ({ codes: d.codes, lock, p: d.p })),
                    { members }
                );
                for (const s of members) groupOfState[s].push(id);
            }
        } else if (orb.mode === MODES.typesOnly) {
            const groups = new Map();
            for (let s = 0; s < S; s++) {
                if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
                const u = stCodes[s].length;
                if (u < orb.minUnlocked) continue;
                const lock = stLock[s];
                const boosted = focusLabels(problem, lock >= 0 ? labelOf(lock) : -1, lock >= 0 ? gradeOf(lock) : 0);
                if (boosted.size === 0) continue;
                const grades = stCodes[s].map(gradeOf).sort((a, b) => a - b);
                const key = `${lock}|${grades.join(',')}`;
                if (!groups.has(key)) groups.set(key, { lock, grades, members: [] });
                groups.get(key).members.push(s);
            }
            let groupCount = 0;
            for (const { lock, grades, members } of groups.values()) {
                if (++groupCount % 64 === 0) yield;
                const draws = yield* drawLines(grades.length, lockMask(lock), lockJunk(lock), {
                    grades,
                    focus: focusLabels(problem, lock >= 0 ? labelOf(lock) : -1, lock >= 0 ? gradeOf(lock) : 0),
                });
                const id = yield* addNode(
                    0,
                    o,
                    draws.map((d) => ({ codes: d.codes, lock, p: d.p })),
                    { members }
                );
                for (const s of members) groupOfState[s].push(id);
            }
        } else if (orb.mode === MODES.randomLines) {
            if (!useMutation) continue;
            const take = Math.max(1, orb.lineCount);
            for (let s = 0; s < S; s++) {
                if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
                const codes = stCodes[s];
                const u = codes.length;
                if (u < Math.max(orb.minUnlocked, take)) continue;
                const lock = stLock[s];
                const picks = combinations(u, take);
                const parts = new Map();
                for (const pick of picks) {
                    const kept = codes.filter((_, i) => !pick.includes(i));
                    const key = `${o}|${lock}|${kept.join(',')}`;
                    let nodeId = mutationNodes.get(key);
                    if (nodeId === undefined) {
                        const keptMask = wantedMaskOf(kept, lock);
                        const keptJunk = kept.filter((c) => labelOf(c) === 0).length + lockJunk(lock);
                        const draws = yield* drawLines(take, keptMask, keptJunk, { cap: orb.cap });
                        nodeId = yield* addNode(
                            2,
                            o,
                            draws.map((d) => ({
                                codes: d.codes.reduce((acc, c) => insertSorted(acc, c), kept),
                                lock,
                                p: d.p,
                            })),
                            { deps: [] }
                        );
                        mutationNodes.set(key, nodeId);
                    }
                    parts.set(nodeId, (parts.get(nodeId) || 0) + 1 / picks.length);
                }
                const list = [...parts.entries()];
                mutationParts[s].push({ orb: o, parts: list });
                for (const [nodeId, weight] of list) nodes[nodeId].deps.push(s, weight);
            }
        } else if (orb.mode === MODES.permute) {
            for (let s = 0; s < S; s++) {
                if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
                const codes = stCodes[s];
                if (codes.length < Math.max(2, orb.minUnlocked)) continue;
                const labels = codes.map(labelOf);
                const grades = codes.map(gradeOf);
                // The first permutation is the starting order, which the game never rolls
                const perms = permutations(grades).slice(1);
                const outcomes = new Map();
                for (const perm of perms) {
                    const next = labels.map((label, i) => codeOf(label, perm[i])).sort((a, b) => a - b);
                    const key = next.join(',');
                    if (!outcomes.has(key)) outcomes.set(key, { codes: next, lock: stLock[s], p: 0 });
                    outcomes.get(key).p += 1 / perms.length;
                }
                singleNodes[s].push(yield* addNode(1, o, [...outcomes.values()], { member: s }));
            }
        } else if (orb.mode === MODES.gradeShift) {
            const same = Math.max(0, 1 - orb.down - orb.up);
            for (let s = 0; s < S; s++) {
                if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
                const codes = stCodes[s];
                if (codes.length < orb.minUnlocked) continue;
                let current = new Map([['', { codes: [], p: 1 }]]);
                for (const code of codes) {
                    const label = labelOf(code);
                    const grade = gradeOf(code);
                    const shifts = [
                        [Math.max(1, grade - 1), orb.down],
                        [grade, same],
                        [Math.min(G, problem.maxGrade, grade + 1), orb.up],
                    ];
                    const next = new Map();
                    for (const entry of current.values()) {
                        for (const [g, p] of shifts) {
                            if (!(p > 0)) continue;
                            const nextCodes = insertSorted(entry.codes, codeOf(label, g));
                            const key = nextCodes.join(',');
                            if (!next.has(key)) next.set(key, { codes: nextCodes, p: 0 });
                            next.get(key).p += entry.p * p;
                        }
                    }
                    current = next;
                }
                const outcomes = [...current.values()].map((e) => ({ ...e, lock: stLock[s] }));
                singleNodes[s].push(yield* addNode(1, o, outcomes, { member: s }));
            }
        }
        yield;
    }

    // Deterministic moves: lock a line (Binding Orb, replaces the old lock) and unlock (free)
    const predecessors = yield* emptyLists(S);
    for (let s = 0; s < S; s++) {
        if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
        const codes = stCodes[s];
        const lock = stLock[s];
        if (binding) {
            const tried = new Set();
            codes.forEach((code, i) => {
                if (tried.has(code)) return;
                tried.add(code);
                let rest = removeAt(codes, i);
                if (lock >= 0) rest = insertSorted(rest, lock);
                const target = stateIndex.get(keyOf(code, rest));
                if (target !== undefined) predecessors[target].push(s, binding.weight, code);
            });
        }
        if (lock >= 0) {
            const target = stateIndex.get(keyOf(-1, insertSorted(codes, lock)));
            if (target !== undefined) predecessors[target].push(s, 0, -1);
        }
    }
    yield;

    // Adding the next line, from any state: the game adds while a line is locked and keeps the lock (checked live)
    const add = upper ? problem.adds[n - problem.adds[0].line + 1] : null;
    const addOut = add ? new Array(S) : null;
    // E[V_up] after the add, the cores left out (Infinity where some draw cannot reach the target)
    const addValue = new Float64Array(S).fill(Infinity);
    // The same with the layer above's own values (its adds only where priced): what a priced add is weighed by
    const addPriced = new Float64Array(S).fill(Infinity);
    const freshCap = Math.min(problem.maxGrade, MEASURED_ODDS.freshLineGrades.cap);
    if (add) {
        for (let s = 0; s < S; s++) {
            if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
            const codes = stCodes[s];
            const lock = stLock[s];
            // The new line never repeats a type the talisman holds, the locked line's included
            const junkHeld = codes.filter((c) => labelOf(c) === 0).length + lockJunk(lock);
            const draws = yield* drawLines(1, wantedMaskOf(codes, lock), junkHeld, { cap: freshCap });
            const lift = (c) => upper.codeOf(labelOf(c), gradeOf(c));
            const lifted = codes.map(lift);
            const upperLock = lock >= 0 ? lift(lock) : -1;
            const out = [];
            let value = 0;
            let priced = 0;
            let mass = 0;
            for (const d of draws) {
                const code = d.codes[0];
                const t = upper.indexOf(upperLock, [...lifted, lift(code)]);
                if (t === undefined || !(d.p > 0)) continue;
                out.push(t, d.p);
                value += d.p * upper.U[t];
                priced += d.p * upper.V[t];
                mass += d.p;
            }
            addOut[s] = out;
            addValue[s] = mass > 0 ? value / mass : Infinity;
            addPriced[s] = mass > 0 ? priced / mass : Infinity;
        }
    }

    // ---- Solve in increasing value ----
    const V = new Float64Array(S).fill(Infinity);
    const best = new Float64Array(S).fill(Infinity);
    // Action per state: type 0 none/goal, 1 orb node, 2 mutation (orb index), 3 lock (code), 4 unlock, 5 add a line
    const actType = new Int8Array(S);
    const actArg = new Int32Array(S).fill(-1);
    const bestType = new Int8Array(S);
    const bestArg = new Int32Array(S).fill(-1);
    const stepOf = new Int32Array(S).fill(-1);
    const finalized = new Uint8Array(S);
    const heap = new IndexedHeap(S + nodes.length);

    const offer = (s, value, type, arg) => {
        if (finalized[s] || !(value < best[s])) return;
        best[s] = value;
        bestType[s] = type;
        bestArg[s] = arg;
        heap.push(s, value);
    };
    const mutationValue = (s, entry) => {
        let num = orbs[entry.orb].weight;
        let den = 0;
        for (const [nodeId, weight] of entry.parts) {
            num += weight * nodes[nodeId].N;
            den += weight * nodes[nodeId].D;
        }
        return den > 0 ? num / den : Infinity;
    };

    for (let s = 0; s < S; s++) {
        if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
        if (isGoal(s)) offer(s, 0, 0, -1);
    }
    // A priced add: a fixed value, since the layer above is final (offered like a goal with a cost)
    if (add && add.weight > 0) {
        for (let s = 0; s < S; s++) {
            if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
            if (addOut[s] && Number.isFinite(addPriced[s])) offer(s, add.weight + addPriced[s], 5, -1);
        }
    }

    let step = 0;
    let work = 0;
    const finalize = (s, value, type, arg) => {
        finalized[s] = 1;
        V[s] = value;
        actType[s] = type;
        actArg[s] = arg;
        stepOf[s] = step;
        const refs = rev[s];
        for (let r = 0; r < refs.length; r += 2) {
            const node = nodes[refs[r]];
            const p = refs[r + 1];
            node.N += p * value;
            node.D += p;
            if (node.done) continue;
            if (node.kind === 0) {
                heap.push(S + refs[r], (node.cost + node.N) / node.D);
            } else if (node.kind === 1) {
                offer(node.member, (node.cost + node.N) / node.D, 1, refs[r]);
            } else {
                const deps = node.deps;
                for (let d = 0; d < deps.length; d += 2) {
                    const t = deps[d];
                    if (finalized[t]) continue;
                    for (const entry of mutationParts[t]) {
                        if (entry.orb === node.orb) offer(t, mutationValue(t, entry), 2, entry.orb);
                    }
                }
                work += deps.length;
            }
        }
        const preds = predecessors[s];
        for (let r = 0; r < preds.length; r += 3) {
            const cost = preds[r + 1];
            offer(preds[r], cost + value, preds[r + 2] >= 0 ? 3 : 4, preds[r + 2]);
        }
        work += refs.length;
    };

    while (heap.size > 0) {
        const id = heap.pop();
        const value = heap.keys[id];
        if (!Number.isFinite(value)) break;
        if (id < S) {
            if (finalized[id]) continue;
            finalize(id, value, bestType[id], bestArg[id]);
        } else {
            const node = nodes[id - S];
            if (node.done) continue;
            node.done = true;
            for (const s of node.members) {
                if (!finalized[s]) finalize(s, value, 1, id - S);
                // A group can hold most of the state space: yield inside it too
                if (work > WORK_PER_SLICE) {
                    work = 0;
                    yield;
                }
            }
        }
        step++;
        if (work > WORK_PER_SLICE) {
            work = 0;
            yield;
        }
    }

    // ---- What a locked state could do by rerolling as it stands, for "keeping the lock costs more" ----
    const rerollValue = new Float64Array(S).fill(Infinity);
    const groupValue = new Map();
    for (let s = 0; s < S; s++) {
        if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
        if (stLock[s] < 0 || !Number.isFinite(V[s])) continue;
        let bestValue = Infinity;
        for (const id of groupOfState[s]) {
            if (!groupValue.has(id)) groupValue.set(id, fixedPoint(V, nodes[id].cost, [[nodes[id].out, 1]]));
            bestValue = Math.min(bestValue, groupValue.get(id));
        }
        for (const id of singleNodes[s]) {
            bestValue = Math.min(bestValue, fixedPoint(V, nodes[id].cost, [[nodes[id].out, 1]]));
        }
        for (const entry of mutationParts[s]) {
            const lists = entry.parts.map(([id, weight]) => [nodes[id].out, weight]);
            bestValue = Math.min(bestValue, fixedPoint(V, orbs[entry.orb].weight, lists));
        }
        rerollValue[s] = bestValue;
    }

    yield;
    // The orb behind each state's chosen reroll
    const actOrb = new Int8Array(S).fill(-1);
    for (let s = 0; s < S; s++) {
        if (actType[s] === 1) actOrb[s] = nodes[actArg[s]].orb;
        else if (actType[s] === 2) actOrb[s] = actArg[s];
    }

    // ---- Expected orb counts under the chosen policy, in the same order ----
    // Slots: each orb, the Binding Orb, then each core the adds use (none without the opt-in)
    const coreHrids = problem.coreHrids || [];
    const BINDING_SLOT = orbs.length;
    const K = orbs.length + 1 + coreHrids.length;
    const addSlot = add ? orbs.length + 1 + coreHrids.indexOf(add.itemHrid) : -1;
    yield;
    const E = new Float64Array(S * K);
    yield;
    // States by the step they were finalized at (a counting sort, stable: a comparator sort of every state is one long
    // pause at the largest sizes)
    yield;
    const stepStart = new Int32Array(step + 2);
    let finalCount = 0;
    for (let s = 0; s < S; s++) {
        if ((s & 8191) === 8191) yield;
        if (!finalized[s]) continue;
        stepStart[stepOf[s] + 1]++;
        finalCount++;
    }
    for (let t = 0; t <= step; t++) stepStart[t + 1] += stepStart[t];
    const order = new Int32Array(finalCount);
    for (let s = 0; s < S; s++) {
        if ((s & 8191) === 8191) yield;
        if (finalized[s]) order[stepStart[stepOf[s]]++] = s;
    }
    yield;
    const NE = nodes.map(() => new Float64Array(K));
    yield;
    const DE = new Float64Array(nodes.length);
    // Per state, for the chosen reroll: the chance one roll is worth keeping (P(better)), and the wanted slots
    // (bit label) that every such roll carries. Both are read at the state's own step, before later states count.
    const keepChance = new Float32Array(S);
    const keepMask = new Int8Array(S);
    const NM = new Int8Array(nodes.length).fill(-1);
    let i = 0;
    let sinceYield = 0;
    while (i < order.length) {
        if (++sinceYield > 200) {
            sinceYield = 0;
            yield;
        }
        let j = i;
        while (j < order.length && stepOf[order[j]] === stepOf[order[i]]) j++;
        for (let x = i; x < j; x++) {
            if ((x & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
            const s = order[x];
            const base = s * K;
            const type = actType[s];
            const arg = actArg[s];
            if (type === 1) {
                const node = nodes[arg];
                for (let k = 0; k < K; k++) E[base + k] = (NE[arg][k] + (k === node.orb ? 1 : 0)) / DE[arg];
                keepChance[s] = DE[arg];
                keepMask[s] = NM[arg];
            } else if (type === 2) {
                const entry = mutationParts[s].find((e) => e.orb === arg);
                let den = 0;
                let mask = -1;
                const num = new Float64Array(K);
                num[arg] = 1;
                for (const [nodeId, weight] of entry.parts) {
                    den += weight * DE[nodeId];
                    mask &= NM[nodeId];
                    for (let k = 0; k < K; k++) num[k] += weight * NE[nodeId][k];
                }
                for (let k = 0; k < K; k++) E[base + k] = num[k] / den;
                keepChance[s] = den;
                keepMask[s] = mask;
            } else if (type === 3 || type === 4) {
                const codes = stCodes[s];
                const lock = stLock[s];
                let target;
                if (type === 3) {
                    let rest = removeAt(codes, codes.indexOf(arg));
                    if (lock >= 0) rest = insertSorted(rest, lock);
                    target = stateIndex.get(keyOf(arg, rest));
                } else {
                    target = stateIndex.get(keyOf(-1, insertSorted(codes, lock)));
                }
                for (let k = 0; k < K; k++) {
                    E[base + k] = E[target * K + k] + (type === 3 && k === BINDING_SLOT ? 1 : 0);
                }
            } else if (type === 5) {
                const out = addOut[s];
                let mass = 0;
                for (let r = 0; r < out.length; r += 2) mass += out[r + 1];
                for (let r = 0; r < out.length; r += 2) {
                    const t = out[r];
                    const q = out[r + 1] / mass;
                    for (let k = 0; k < K; k++) E[base + k] += q * upper.E[t * K + k];
                }
                E[base + addSlot] += add.count;
            }
        }
        for (let x = i; x < j; x++) {
            if ((x & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
            const s = order[x];
            const refs = rev[s];
            const outcomeMask = wantedMaskOf(stCodes[s], stLock[s]);
            for (let r = 0; r < refs.length; r += 2) {
                const nodeId = refs[r];
                const p = refs[r + 1];
                DE[nodeId] += p;
                NM[nodeId] &= outcomeMask;
                const acc = NE[nodeId];
                for (let k = 0; k < K; k++) acc[k] += p * E[s * K + k];
            }
        }
        i = j;
    }

    // ---- With unpriced adds: the value and counts of adding lines only where the target needs them ----
    // U = V where V is finite, else the add's value without its cores (the lock kept). EU holds the counts of the
    // states where U is not V.
    const U = new Float64Array(V);
    const EU = new Map();
    if (add) {
        for (let s = 0; s < S; s++) {
            if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
            if (Number.isFinite(V[s]) || !Number.isFinite(addValue[s])) continue;
            U[s] = addValue[s];
            const counts = new Float64Array(K);
            const out = addOut[s];
            let mass = 0;
            for (let r = 0; r < out.length; r += 2) mass += out[r + 1];
            for (let r = 0; r < out.length; r += 2) {
                const at = upper.countsOf(out[r]);
                for (let k = 0; k < K; k++) counts[k] += (out[r + 1] / mass) * at[k];
            }
            counts[addSlot] += add.count;
            EU.set(s, counts);
        }
    }

    // Keep only what advice needs. The solution is built outside this scope, so the closures above (and the
    // reverse edges, heap and accumulators they reach) are not pinned by a cached solution.
    return makeSolution({
        problem,
        mutationUsed: useMutation || !orbs.some((o) => o.mode === MODES.randomLines),
        V,
        E,
        actType,
        actArg,
        actOrb,
        rerollValue,
        keepChance,
        keepMask,
        orbHrids: [...orbs.map((o) => o.hrid), binding ? binding.hrid : '', ...coreHrids],
        stateIndex,
        ...(upper
            ? {
                  U,
                  EU,
                  add,
                  addValue,
                  upper,
                  mutationUsed: upper.mutationUsed && (useMutation || !orbs.some((o) => o.mode === MODES.randomLines)),
              }
            : { U: V, EU }),
    });
}

/**
 * The solution object advice reads: values, moves and counts per state, and the state lookup.
 * @param {Object} parts
 * @returns {Object}
 */
function makeSolution(parts) {
    const { problem, stateIndex } = parts;
    const G = problem.G;
    const C = (problem.m + 1) * G;
    const keyOf = (lock, codes) => {
        let key = codes.length * (C + 1) + lock + 1;
        for (const code of codes) key = key * (C + 1) + code + 1;
        return key;
    };
    const K = parts.orbHrids.length;
    return {
        ...parts,
        stateCount: parts.V.length,
        /** @returns {ArrayLike<number>} expected counts per slot from a state (with unpriced adds where needed) */
        countsOf: (index) => parts.EU.get(index) || parts.E.subarray(index * K, index * K + K),
        /** @returns {number|undefined} state index of a compressed state */
        indexOf: (lock, codes) =>
            stateIndex.get(
                keyOf(
                    lock,
                    [...codes].sort((a, b) => a - b)
                )
            ),
        codeOf: (label, grade) => label * G + (Math.min(Math.max(grade, 1), G) - 1),
        labelOf: (code) => Math.floor(code / G),
        gradeOf: (code) => (code % G) + 1,
    };
}

/**
 * Compress a real list of modifiers into the solver's state.
 * @param {Object} solution
 * @param {Array<{hrid: string, grade: number}>} modifiers
 * @param {string} lockedHrid
 * @returns {{index: number|undefined, lineCodes: number[], lockIndex: number}}
 */
export function encodeLines(solution, modifiers, lockedHrid) {
    const { wanted } = solution.problem;
    const used = new Set();
    const lineCodes = modifiers.map((mod) => {
        let label = wanted.findIndex((w) => w.hrid === mod.hrid) + 1;
        // A talisman never holds one type twice; a malformed one is read with the extra copy as junk
        if (label > 0 && used.has(label)) label = 0;
        if (label > 0) used.add(label);
        return solution.codeOf(label, Number(mod.grade) || 1);
    });
    const lockIndex = lockedHrid ? modifiers.findIndex((mod) => mod.hrid === lockedHrid) : -1;
    const lock = lockIndex >= 0 ? lineCodes[lockIndex] : -1;
    const unlocked = lineCodes.filter((_, i) => i !== lockIndex);
    return { index: solution.indexOf(lock, unlocked), lineCodes, lockIndex };
}

/**
 * Whether real lines meet the target: at least `need` of the pool's lines present at their minimum grade (checked
 * on the raw grades, never the compressed state). A type listed twice counts once.
 * @param {Array<{hrid: string, grade: number}>} modifiers
 * @param {Array<{hrid: string, minGrade: number}>} targets
 * @param {number|null} [need] - Default: every line of the pool
 * @returns {boolean}
 */
export function meetsTarget(modifiers, targets, need) {
    const { pool, need: wantedCount } = normalizeTarget(targets, need);
    if (pool.length === 0) return false;
    const holds = (t) => (modifiers || []).some((mod) => mod.hrid === t.hrid && mod.grade >= t.minGrade);
    if (pool.some((t) => t.required === true && !holds(t))) return false;
    return pool.filter(holds).length >= wantedCount;
}

/**
 * The value of rerolling from a state with one orb and keeping the better roll each time:
 * the least x with x = cost + Σ p·min(x, V(s')), over outcome lists (state, p) with a weight each.
 */
function fixedPoint(V, cost, lists) {
    const outcomes = [];
    for (const [out, weight] of lists) {
        for (let r = 0; r < out.length; r += 2) {
            const value = V[out[r]];
            if (Number.isFinite(value)) outcomes.push([value, out[r + 1] * weight]);
        }
    }
    outcomes.sort((a, b) => a[0] - b[0]);
    let num = cost;
    let den = 0;
    let best = Infinity;
    for (const [value, p] of outcomes) {
        if (den > 0 && value >= num / den) break;
        num += p * value;
        den += p;
        best = Math.min(best, num / den);
    }
    return best;
}

/**
 * The cheapest way to lock an unlocked line that already meets its slot, then go on from there.
 * @returns {{modifierHrid: string, value: number}|null} null when no such line or no Binding Orb
 */
function lockFirstValue(solution, modifiers, lineCodes, lockIndex) {
    const binding = solution.problem.binding;
    if (!binding) return null;
    const { wanted } = solution.problem;
    const lock = lockIndex >= 0 ? lineCodes[lockIndex] : -1;
    let best = null;
    lineCodes.forEach((code, i) => {
        if (i === lockIndex) return;
        const label = solution.labelOf(code);
        if (label === 0 || modifiers[i].grade < wanted[label - 1].minGrade) return;
        const rest = lineCodes.filter((_, k) => k !== i && k !== lockIndex);
        if (lock >= 0) rest.push(lock);
        const index = solution.indexOf(code, rest);
        const value = index === undefined ? Infinity : binding.weight + solution.V[index];
        if (Number.isFinite(value) && (!best || value < best.value)) {
            best = { modifierHrid: modifiers[i].hrid, value, index };
        }
    });
    return best;
}

function countsAt(solution, index) {
    const K = solution.orbHrids.length;
    const at = solution.countsOf ? solution.countsOf(index) : solution.E.subarray(index * K, index * K + K);
    const counts = {};
    for (let k = 0; k < K; k++) {
        const value = at[k];
        if (solution.orbHrids[k] && value > 1e-9)
            counts[solution.orbHrids[k]] = (counts[solution.orbHrids[k]] || 0) + value;
    }
    return counts;
}

/** The move that adds the next line, from a layer's add */
function addMove(add) {
    return { kind: 'add', itemHrid: add.itemHrid, count: add.count, lineNumber: add.line };
}

/**
 * An unpriced add worth suggesting from a state: adding the next line first (then rerolling, adding more lines only
 * where the target needs them) is expected to cost fewer orbs. Its cores are not weighed: they have no price.
 * @returns {Object|null} {move, value, saving} with values on the solution's weight scale
 */
function addSuggestion(solution, index, value) {
    const add = solution.add;
    if (!add || add.weight > 0 || !solution.addValue) return null;
    const after = solution.addValue[index];
    if (!Number.isFinite(after) || !(after < value * (1 - 1e-9))) return null;
    return { move: addMove(add), value: after, saving: value - after };
}

/**
 * The cores without a weight among the adds a target needing `need` lines takes from `n` lines (deduplicated).
 * @returns {string[]}
 */
function unpricedCores(problem, n, need) {
    const out = [];
    for (const a of problem.adds || []) {
        if (a.line > n && a.line <= Math.max(need, n + 1) && !(a.weight > 0) && !out.includes(a.itemHrid)) {
            out.push(a.itemHrid);
        }
    }
    return out;
}

/**
 * The recommended move for a real talisman.
 * @param {Object} solution
 * @param {Object} talisman - characterTalismans entry
 * @param {Array<{hrid: string, minGrade: number}>} targets
 * @param {number|null} [need] - How many of the pool are needed (default: all); the figure the solution was built with
 * @returns {Object} advice: {status, move?, value?, counts?}
 *   status 'met' | 'accept' | 'discard' | 'move' | 'unreachable' | 'unknownState'
 */
export function advise(solution, talisman, targets, need) {
    const modifiers = talisman?.modifiers || [];
    const pending = Array.isArray(talisman?.pendingModifiers) ? talisman.pendingModifiers : null;
    const locked = talisman?.lockedModifierHrid || '';

    if (pending && pending.length > 0) {
        // Hard rule: a pending result that meets the target is always taken
        if (meetsTarget(pending, targets, need)) return { status: 'accept', value: 0, counts: {}, met: true };
        const current = encodeLines(solution, modifiers, locked).index;
        const next = encodeLines(solution, pending, locked).index;
        if (current === undefined || next === undefined) return { status: 'unknownState' };
        // Both sides on one basis: V where either is finite (a side with V infinite needs an unpriced add, so it loses
        // to one that reaches the target without; its cores never count as free), else U, the value of adding the
        // lines the target needs with their unpriced cores left out on both sides
        const finite = Number.isFinite(solution.V[current]) || Number.isFinite(solution.V[next]);
        const values = finite || !solution.U ? solution.V : solution.U;
        const keep = values[current];
        const take = values[next];
        if (!Number.isFinite(keep) && !Number.isFinite(take)) return { status: 'unreachable' };
        // A new roll that already meets the current lines' worth is taken only when strictly better
        if (meetsTarget(modifiers, targets, need) || keep <= take) {
            return { status: 'discard', value: keep, counts: countsAt(solution, current), otherValue: take };
        }
        return { status: 'accept', value: take, counts: countsAt(solution, next), otherValue: keep };
    }

    // Hard rule: a met target recommends nothing
    if (meetsTarget(modifiers, targets, need)) return { status: 'met', value: 0, counts: {} };

    const { index, lineCodes, lockIndex } = encodeLines(solution, modifiers, locked);
    if (index === undefined) return { status: 'unknownState' };
    const value = solution.V[index];
    if (!Number.isFinite(value)) {
        // Only adding lines reaches the target (it needs more lines than it has), and some core on the way has no
        // price, so the adds are not weighed. The lock, if any, is kept
        const after = solution.U ? solution.U[index] : Infinity;
        if (!Number.isFinite(after) || !solution.add) return { status: 'unreachable' };
        const needed = need ?? solution.problem.need;
        return {
            status: 'move',
            move: addMove(solution.add),
            value: after,
            counts: countsAt(solution, index),
            addRequired: {
                ...addMove(solution.add),
                need: needed,
                unpriced: !(solution.add.weight > 0),
                unpricedCores: unpricedCores(solution.problem, solution.problem.n, needed),
            },
        };
    }
    const type = solution.actType[index];
    const arg = solution.actArg[index];
    const counts = countsAt(solution, index);
    const { orbs, wanted } = solution.problem;
    const extraFor = (advised) => {
        const suggestion = addSuggestion(solution, index, advised);
        return suggestion ? { addSuggestion: suggestion } : {};
    };
    const extra = extraFor(value);

    if (type === 5) return { status: 'move', move: addMove(solution.add), value, counts };

    if (type === 1 || type === 2) {
        const orb = orbs[solution.actOrb[index]];
        const move = { kind: 'orb', itemHrid: orb.hrid, mode: orb.mode };
        if (orb.mode === MODES.typesOnly) {
            const lockCode = lockIndex >= 0 ? lineCodes[lockIndex] : -1;
            const boosted = focusLabels(
                solution.problem,
                lockCode >= 0 ? solution.labelOf(lockCode) : -1,
                lockCode >= 0 ? solution.gradeOf(lockCode) : 0
            );
            move.focusHrids = wanted.filter((_, i) => boosted.has(i + 1)).map((w) => w.hrid);
        }
        // A line that meets its slot is rerolled unlocked only when locking it is shown to cost more
        // How often a roll is worth keeping; the line is named only when every keeper carries one the talisman lacks
        const have = lineCodes.reduce(
            (mask, code) => (solution.labelOf(code) > 0 ? mask | (1 << solution.labelOf(code)) : mask),
            0
        );
        const shared = solution.keepMask[index] & ~have;
        const common = [];
        for (let label = 1; label <= wanted.length; label++)
            if (shared & (1 << label)) common.push(wanted[label - 1].hrid);
        move.keepChance = solution.keepChance[index];
        if (common.length === 1) move.keepLineHrid = common[0];
        const lockFirst = lockFirstValue(solution, modifiers, lineCodes, lockIndex);
        if (lockFirst && lockFirst.value <= value * (1 + 1e-9)) {
            // A tie goes to the lock
            const lockCounts = countsAt(solution, lockFirst.index);
            const bindingHrid = solution.problem.binding.hrid;
            lockCounts[bindingHrid] = (lockCounts[bindingHrid] || 0) + 1;
            return {
                status: 'move',
                move: { kind: 'lock', itemHrid: bindingHrid, modifierHrid: lockFirst.modifierHrid },
                value: lockFirst.value,
                counts: lockCounts,
                ...extraFor(lockFirst.value),
            };
        }
        return { status: 'move', move, value, counts, ...(lockFirst ? { lockFirst } : {}), ...extra };
    }
    if (type === 3) {
        const line = lineCodes.findIndex((code, i) => code === arg && i !== lockIndex);
        return {
            status: 'move',
            move: { kind: 'lock', itemHrid: solution.problem.binding?.hrid, modifierHrid: modifiers[line]?.hrid },
            value,
            counts,
            ...extra,
        };
    }
    if (type === 4) {
        return {
            status: 'move',
            move: { kind: 'unlock' },
            value,
            counts,
            stayLockedValue: solution.rerollValue[index],
            ...extra,
        };
    }
    return { status: 'unknownState' };
}

export const REROLL_MODES = MODES;
