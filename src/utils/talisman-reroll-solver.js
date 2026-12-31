/**
 * Talisman reroll solver
 *
 * Given a talisman and a target (a pool of up to ten wanted lines, each a modifier type and a minimum grade, and
 * how many of them are needed: all by default, or any K), finds the strategy that reaches the target for the least
 * expected orb spend, and how many of each orb it uses on average.
 *
 * METHOD — exact dynamic program over a compressed state, solved in increasing order of value (Dijkstra-style).
 *
 * Goal: at least `need` of the wanted slots hold a line at or above their minimum grade (every slot when need is the
 * pool size), and every slot marked required is among them. With `high`, at least `high.count` of those lines are also
 * at `high.grade` or above, whichever they are. The state space is the same for every need and every required set;
 * only which states are absorbing changes.
 *
 * State: the talisman's lines as a multiset, each line reduced to (label, grade): its label is the wanted slot
 * whose type it carries, or "junk" for any other type, and its grade, clamped to G. G is the game's top grade
 * whenever the state space fits under CLAMP_STATE_LIMIT, so the model is exact; only a large target clamps lower
 * (never below its highest minimum + 0..2). The locked line, if any, is kept apart. Junk lines are
 * interchangeable, but their grades are kept, because Focus, Exchange and Attunement can turn a junk line's grade
 * into a wanted one. Wanted slots the solver cannot tell apart (the same draw weight, focusability, minimum grade and
 * required flag) share one label, a class that a talisman may hold up to its size of lines from: which of them it holds
 * changes no odds and no cost, so the merge is exact, and ten lines at one grade need fewer states than two apart.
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
 * Odds the client does not carry, since the server rolls them: the grade odds as the game's developer gave them, the
 * rest measured live on the test server. A measured figure is a share of lines, with the sample size it came from.
 */
export const MEASURED_ODDS = Object.freeze({
    /**
     * A full reroll with cap G6, confirmed by the game's developer (2026-12-30): each grade is half as likely as the
     * one below, 50.79 / 25.40 / 12.70 / 6.35 / 3.17 / 1.59%. 2,188 lines measured before that agree within chance
     * (the first 1,288: 51.0 / 23.9 / 14.1 / 6.8 / 3.0 / 1.2).
     */
    fullRerollGrades: Object.freeze({
        odds: Object.freeze([32 / 63, 16 / 63, 8 / 63, 4 / 63, 2 / 63, 1 / 63]),
        lines: 2188,
    }),
    /**
     * Reshaping Orb (full reroll, cap G4), 200 rolls / 800 lines: 52.4 / 24.9 / 15.1 / 7.6 — the curve above cut at
     * G4 and renormalized (53.3 / 26.7 / 13.3 / 6.7), so a cap is modeled as truncate-and-renormalize.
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
     * / G3 15.4, the Reforging curve cut at G3 and renormalized (57.1 / 28.6 / 14.3). The same for every source:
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

/**
 * Above this many states the solver leaves Mutation out (its outcome fan-out is the expensive part). Measured (n = 4):
 * 140,442 states take 3.7 s with it and 2.1 s without, 289,290 take 11.6 s and 4.9 s.
 */
export const MUTATION_STATE_LIMIT = 150000;

/**
 * The most wanted lines a target may hold: as many as one Focus Orb takes (`talismanInfo.focusPickLimit`, 10). What a
 * solve costs depends on how many kinds of line there are, not on how many lines (see {@link wantedClasses}): n = 4,
 * G = 6 is 5,733 states for ten lines alike and 2,313,522 for ten that all differ, which {@link MAX_STATES} refuses.
 */
export const MAX_WANTED_LINES = 10;

/**
 * The most states a solve may have. Measured (n = 4): 289,290 states (6 kinds of line, G6) peak at 0.59 GB and take
 * 4.4 s, about what 140,442 took before the outcomes moved into typed arrays; seven kinds at G6 (538,902) are refused.
 * Past it grades cannot be clamped honestly (a line wanted at G6 needs G6), so the target is refused.
 */
export const MAX_STATES = 300000;

/** The largest state space solved at the game's top grade; above it grades are clamped lower */
export const CLAMP_STATE_LIMIT = 60000;

/** Heap-loop work (edges relaxed) between yields: about a millisecond or two, so a slice stays short */
const WORK_PER_SLICE = 8000;

/**
 * Mutation counts as this much dearer than it is: on a two-line talisman at equal prices it is the very same roll as
 * Reforging, and rounding alone would name one or the other as prices move
 */
const MUTATION_TIE = 1 + 1e-12;

/** Two values this close, relatively, are the same value reached by different sums */
const VALUE_TIE = 1e-9;

/** Per-state loops yield every 128 states: each state can cost a fixed-point solve, so 2048 ran to 100 ms or more */
const STATE_YIELD_MASK = 127;

/** Enumeration and allocation yield every 1024 states: a state costs microseconds there */
const ENUMERATE_YIELD_MASK = 1023;

/**
 * The states a solve would have: the grade levels clamp lower while the space is over {@link CLAMP_STATE_LIMIT}, never
 * below the highest minimum grade.
 * @param {number} n - Lines on the talisman
 * @param {number|number[]} m - Wanted slots: a count when all differ, else the size of each class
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
 * The states a target would need, counted as {@link buildProblem} counts them. A line that cannot roll is counted too,
 * and so are optional lines a solve would drop, so this is never lower than what the solve needs.
 * @param {number} n - Lines on the talisman
 * @param {Array<{hrid: string, minGrade: number, required?: boolean}>} targets
 * @param {Object} modifierDetailMap
 * @param {number} maxGrade
 * @param {{count: number, grade: number}|null} [high] - The "at least J of them at grade H" rule, if any
 * @returns {{G: number, states: number}}
 */
export function targetStates(n, targets, modifierDetailMap, maxGrade, high = null) {
    const wanted = targets.map((t) => wantedLine(t, modifierDetailMap?.[t.hrid]));
    const { sizes } = wantedClasses(wanted);
    const top = Math.max(1, Math.floor(high?.grade) || 1, ...wanted.map((w) => w.minGrade));
    return effectiveStates(n, sizes, top, maxGrade);
}

/** One wanted slot as the solver reads it */
function wantedLine(target, detail) {
    return {
        hrid: target.hrid,
        minGrade: Math.floor(target.minGrade),
        weight: Number(detail?.weight) || 0,
        focusable: isFocusable(detail),
        ...(target.required === true ? { required: true } : {}),
    };
}

/**
 * The wanted slots grouped into classes the solver cannot tell apart.
 * @param {Array<{weight: number, focusable: boolean, minGrade: number, required?: boolean}>} wanted
 * @returns {{sizes: number[], classOf: number[], first: number[]}} `sizes[c - 1]` lines in class c, `classOf[i]` the
 *   class (from 1) of slot i, `first[c - 1]` the index of a slot in class c
 */
export function wantedClasses(wanted) {
    const at = new Map();
    const sizes = [];
    const first = [];
    const classOf = wanted.map((w, i) => {
        const key = `${w.weight}|${w.focusable ? 1 : 0}|${w.minGrade}|${w.required ? 1 : 0}`;
        if (!at.has(key)) {
            at.set(key, sizes.length + 1);
            sizes.push(0);
            first.push(i);
        }
        const label = at.get(key);
        sizes[label - 1]++;
        return label;
    });
    return { sizes, classOf, first };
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
 * @param {boolean} [requiredOnly] - With `problem.high` an optional type can still be the high line, so neither set is
 *   always the better one and the solver weighs both: the full set, and (true) the one without the optional types,
 *   empty where it is no choice of its own
 * @returns {Set<number>}
 */
export function focusLabels(problem, lockLabel, lockGrade, requiredOnly = false) {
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
        if (optionalFilled && !w.required && (requiredOnly || !problem.high)) return;
        labels.add(i + 1);
    });
    // The pruned set is used only when it is not empty. A required line that cannot be focused (a Special) still
    // changes with a Focus reroll, which redraws the types of the unlocked lines, so a Focus on the optional picks
    // stays legal (and may be the cheapest move): the solver values these same picks and advise emits them.
    // Chosen over valuing both sets per state: no extra states or nodes.
    if (requiredOnly) return labels.size < fallback.size ? labels : new Set();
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
 * How many states a problem has: line multisets with at most a class's size of its lines, times the lock choices.
 * @param {number} n - Lines
 * @param {number|number[]} m - Wanted slots: a count when all differ, else the size of each class
 * @param {number} G - Grade levels
 * @returns {number}
 */
export function countStates(n, m, G) {
    const sizes = Array.isArray(m) ? m : new Array(m).fill(1);
    const lines = (u, classes) => {
        // ways[k]: multisets of k lines from the classes so far (a class adds up to its size, junk any number)
        let ways = [1];
        for (const size of [...classes, u]) {
            const next = new Array(u + 1).fill(0);
            ways.forEach((w, held) => {
                for (let k = 0; k <= Math.min(size, u - held); k++) next[held + k] += w * multichoose(G, k);
            });
            ways = next;
        }
        return ways[u];
    };
    let total = lines(n, sizes) + G * lines(n - 1, sizes);
    sizes.forEach((size, c) => {
        const rest = sizes.slice();
        rest[c] = size - 1;
        total += G * lines(n - 1, rest);
    });
    return total;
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
 * Grade odds of a full or mutation reroll under a cap: the known curve truncated at the cap and renormalized.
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
 * `high` asks for more on top: at least `count` of the lines held for the pool (each at its own minimum or above) at
 * `grade` or above. Which of them does not matter. It is null when it adds nothing: no count, a pool of one (its own
 * minimum says it), or a grade every minimum already reaches; the count is never more than `need`.
 * @param {number|null} [need]
 * @param {{count: number, grade: number}|null} [high]
 * @returns {{pool: Array<{hrid: string, minGrade: number, required?: boolean}>, need: number, requiredCount: number,
 *   high: {count: number, grade: number}|null}}
 *   need is 0 for an empty pool. Only a required entry carries `required` (true) in the returned pool.
 */
export function normalizeTarget(targets, need, high = null) {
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
    const needed =
        pool.length === 0 ? 0 : Math.min(pool.length, Math.max(requiredCount, asked >= 1 ? asked : pool.length));
    const count = Math.min(needed, Math.floor(Number(high?.count)) || 0);
    const grade = Math.floor(Number(high?.grade)) || 0;
    const adds = count >= 1 && pool.length > 1 && pool.some((t) => Math.floor(t.minGrade) < grade);
    return { pool, need: needed, requiredCount, high: adds ? { count, grade } : null };
}

/**
 * Turn game data and a target into a solver problem, or say why there is nothing to solve.
 * @param {Object} input
 * @param {string} input.talismanTypeHrid
 * @param {number} input.lineCount - Lines on the talisman now
 * @param {Array<{hrid: string, minGrade: number}>} input.targets - The pool of wanted lines
 * @param {number|null} [input.need] - How many of the pool are needed (default: all of it)
 * @param {{count: number, grade: number}|null} [input.high] - How many of them at a higher grade (normalizeTarget)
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
    high: highInput = null,
    info,
    modifierDetailMap,
    weights,
    addLine = null,
}) {
    if (!info || !modifierDetailMap) return { status: 'noData' };
    const n = Math.floor(lineCount) || 0;
    if (n <= 0) return { status: 'empty' };
    const normalized = normalizeTarget(targets, needInput, highInput);
    const { need, high } = normalized;
    // When the required lines already fill K, an optional line can never help: leave it out of the solve (it would
    // otherwise raise its draw weight, join the Focus picks and inflate the cost). The target the player set is
    // untouched; only the problem is built from the required lines. With a higher grade asked of some of them an
    // optional line at that grade still helps, so all stay.
    const wantedList =
        !high && need > 0 && need <= normalized.requiredCount
            ? normalized.pool.filter((t) => t.required === true)
            : normalized.pool;
    if (wantedList.length === 0) return { status: 'noTarget' };
    const maxGrade = Number(info.maxGrade) || 6;
    if (high && high.grade > maxGrade) return { status: 'impossible', reason: 'highGradeAboveCap' };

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
    if (need > n + adds.length) {
        const required = rollable.filter((t) => t.required === true).length;
        return { status: 'impossible', reason: 'needsMoreLines', need, required };
    }
    const seen = new Set(rollable.map((t) => t.hrid));

    const pool = Object.values(modifierDetailMap).filter(
        (d) => d && d.talismanTypeHrid === talismanTypeHrid && Number(d.weight) > 0
    );
    const wanted = rollable.map((t) => wantedLine(t, modifierDetailMap[t.hrid]));
    const { sizes } = wantedClasses(wanted);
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
    // The same orb with a second choice of types to boost (see focusLabels)
    if (high && wanted.some((w) => w.required && w.focusable) && wanted.some((w) => !w.required && w.focusable)) {
        orbs.push(...orbs.filter((o) => o.mode === MODES.typesOnly).map((o) => ({ ...o, requiredOnly: true })));
    }
    const bindingHrid = info.lockInputItemHrid || '';
    const bindingWeight = Number(weights?.[bindingHrid]);
    const binding = bindingHrid && bindingWeight > 0 ? { hrid: bindingHrid, weight: bindingWeight } : null;
    if (orbs.length === 0) return { status: 'noOrbs' };

    // The top grade when it fits; otherwise the smallest clamp at or above the highest minimum that does
    const highestMin = Math.max(high?.grade || 1, ...wanted.map((w) => w.minGrade));
    const { G: gradeLevels, states } = effectiveStates(n, sizes, highestMin, maxGrade);
    if (states > MAX_STATES) {
        return {
            status: 'impossible',
            reason: 'tooManyStates',
            rollable: wanted.length,
            states,
            max: MAX_STATES,
            high,
        };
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
        ...(high ? { high } : {}),
    };
    if (adds.length === 0) return { status: 'ok', problem };

    // One layer per line count above this one, each with its own grade clamp (as a solve at that count would have).
    // A layer over MAX_STATES and every layer above it are left out: the lines below are planned without that add.
    const layers = [];
    for (let k = 1; k <= adds.length; k++) {
        const layer = effectiveStates(n + k, sizes, highestMin, maxGrade);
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

const exchangeOrderCache = new Map();
/** The orders an Exchange can give `length` lines, as indexes: the starting order comes first and is never rolled */
function exchangeOrders(length) {
    if (!exchangeOrderCache.has(length)) {
        exchangeOrderCache.set(length, permutations(Array.from({ length }, (_, i) => i)).slice(1));
    }
    return exchangeOrderCache.get(length);
}

/**
 * The number a state is looked up by. A state holds n unlocked lines, or n - 1 and a locked one; any other shape is -1,
 * which is no state's key. Every key stays under 2^30 for four lines, where a Map is fastest.
 * @param {number} n - Lines on the talisman
 * @param {number} C - Line codes
 * @returns {{keyOf: function(number, number[]): number, codesKey: function(number[]): number,
 *   lockBase: function(number): number}} `keyOf(lock, codes)` is `lockBase(lock) + codesKey(codes)`; codes are sorted
 */
function stateKeys(n, C) {
    const base = C + 1;
    const codesKey = (codes) => {
        let key = 0;
        for (let i = 0; i < codes.length; i++) key = key * base + codes[i] + 1;
        return key;
    };
    const lockBase = (lock) => (lock < 0 ? 0 : base ** n + lock * base ** (n - 1));
    const keyOf = (lock, codes) => (codes.length === (lock < 0 ? n : n - 1) ? lockBase(lock) + codesKey(codes) : -1);
    return { keyOf, codesKey, lockBase };
}

/** Rows of (state, chance) or (state, code) pairs in two typed arrays that grow, 12 bytes a pair */
class PairList {
    constructor() {
        this.length = 0;
        this.a = new Int32Array(1 << 16);
        this.b = new Float64Array(1 << 16);
    }

    push(a, b) {
        if (this.length === this.a.length) {
            const more = Math.ceil(this.length * 1.6);
            const nextA = new Int32Array(more);
            nextA.set(this.a);
            this.a = nextA;
            const nextB = new Float64Array(more);
            nextB.set(this.b);
            this.b = nextB;
        }
        this.a[this.length] = a;
        this.b[this.length++] = b;
    }
}

/**
 * The same pairs the other way round: for each target, the rows that point at it, in row order.
 * @param {PairList} pairs - Pairs of (target, value)
 * @param {Int32Array} rowStart - Where each row begins, and the end of the last
 * @param {number} targets - How many targets there are
 * @returns {Generator<undefined, {start: Int32Array, row: Int32Array, value: Float64Array}>}
 */
function* reversed(pairs, rowStart, targets) {
    const { a, b, length } = pairs;
    const start = new Int32Array(targets + 1);
    for (let e = 0; e < length; e++) {
        if ((e & 0x3ffff) === 0x3ffff) yield;
        start[a[e] + 1]++;
    }
    for (let t = 0; t < targets; t++) start[t + 1] += start[t];
    yield;
    const at = start.slice(0, targets);
    const row = new Int32Array(length);
    yield;
    const value = new Float64Array(length);
    yield;
    for (let i = 0, e = 0; i < rowStart.length - 1; i++) {
        for (; e < rowStart[i + 1]; e++) {
            if ((e & 0x1ffff) === 0x1ffff) yield;
            const slot = at[a[e]]++;
            row[slot] = i;
            value[slot] = b[e];
        }
    }
    return { start, row, value };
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
    const { high = null } = problem;
    // Labels in here are classes of wanted slots, 1 to M (see wantedClasses); 0 is junk
    const { sizes, classOf, first } = wantedClasses(wanted);
    const M = sizes.length;
    const kinds = first.map((i) => wanted[i]);
    const C = (M + 1) * G;
    const codeOf = (label, grade) => label * G + (Math.min(Math.max(grade, 1), G) - 1);
    const labelOf = (code) => Math.floor(code / G);
    const gradeOf = (code) => (code % G) + 1;
    const avgJunk = junkCount > 0 ? junkWeight / junkCount : 0;
    const { keyOf, codesKey, lockBase } = stateKeys(n, C);

    // ---- Enumerate states ----
    const stateIndex = new Map();
    const stLock = [];
    const stCodes = [];
    const addState = (lock, codes) => {
        stateIndex.set(keyOf(lock, codes), stLock.length);
        stLock.push(lock);
        stCodes.push(codes);
    };
    // Lines held per class, packed four bits each into a number (a talisman holds four lines): the 40 bits of ten
    // classes are past the bitwise operators, so counts are read and raised by arithmetic
    const unit = [0];
    for (let label = 1; label <= M; label++) unit.push(16 ** (label - 1));
    const heldIn = (held, label) => Math.floor(held / unit[label]) % 16;
    const heldOf = (codes, lock) => {
        let held = 0;
        for (const code of codes) held += unit[labelOf(code)];
        return lock >= 0 ? held + unit[labelOf(lock)] : held;
    };
    /** The classes a state holds every line of, as bits by label */
    const wholeMaskOf = (codes, lock) => {
        const held = heldOf(codes, lock);
        let mask = 0;
        for (let label = 1; label <= M; label++) if (heldIn(held, label) === sizes[label - 1]) mask |= 1 << label;
        return mask;
    };
    // A generator, yielding every few thousand states, so a big state space never holds the thread for long
    const enumerate = function* (lock, length, start, codes, held) {
        if (codes.length === length) {
            addState(lock, codes);
            if ((stLock.length & ENUMERATE_YIELD_MASK) === 0) yield;
            return;
        }
        for (let code = start; code < C; code++) {
            const label = labelOf(code);
            if (label > 0 && heldIn(held, label) >= sizes[label - 1]) continue;
            yield* enumerate(lock, length, code, [...codes, code], held + unit[label]);
        }
    };
    yield* enumerate(-1, n, 0, [], 0);
    for (let lock = 0; lock < C; lock++) {
        yield* enumerate(lock, n - 1, 0, [], unit[labelOf(lock)]);
    }
    const S = stLock.length;
    const useMutation = options.mutation !== false && S <= (options.mutationStateLimit ?? MUTATION_STATE_LIMIT);
    yield;

    const isGoal = (s) => {
        const lock = stLock[s];
        const all = lock >= 0 ? [...stCodes[s], lock] : stCodes[s];
        let met = 0;
        let atHigh = 0;
        for (let j = 1; j <= M; j++) {
            const { minGrade, required } = kinds[j - 1];
            const held = all.filter((code) => labelOf(code) === j && gradeOf(code) >= minGrade);
            const holds = held.length;
            if (high) atHigh += held.filter((code) => gradeOf(code) >= high.grade).length;
            // A required line that is missing fails the goal whatever else is present
            if (required && holds < sizes[j - 1]) return false;
            met += holds;
        }
        return met >= need && (!high || atHigh >= high.count);
    };

    // ---- Type draws ----
    const labelOptions = (held, junkUsed, focus) => {
        const options = [];
        let total = 0;
        for (let j = 1; j <= M; j++) {
            const left = sizes[j - 1] - heldIn(held, j);
            if (left <= 0) continue;
            const w = kinds[j - 1];
            const weight = left * w.weight * (focus && w.focusable && focus.has(j) ? focusMult : 1);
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
    const drawLines = function* (count, keptHeld, keptJunk, { cap = 0, grades = null, focus = false }) {
        let current = new Map([[0, { codes: [], held: keptHeld, junk: keptJunk, p: 1 }]]);
        for (let i = 0; i < count; i++) {
            const next = new Map();
            let seen = 0;
            for (const entry of current.values()) {
                // The biggest draws (a full reroll of every line) are tens of thousands of outcomes: yield inside
                if (++seen % 128 === 0) yield;
                const lineGrades = grades ? [[grades[i], 1]] : gradeDist(cap);
                for (const [label, pl] of labelOptions(entry.held, entry.junk, focus)) {
                    for (const [grade, pg] of lineGrades) {
                        const codes = insertSorted(entry.codes, codeOf(label, grade));
                        const key = codesKey(codes);
                        const found = next.get(key);
                        if (found) found.p += entry.p * pl * pg;
                        else
                            next.set(key, {
                                codes,
                                held: entry.held + unit[label],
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
    // Every node's outcomes (state, chance), row by row: one pair of typed arrays, since they are most of the memory
    const outcomePairs = new PairList();
    const nodeEnds = [0];
    const addNode = function* (kind, orb, lock, outcomes, extra) {
        const id = nodes.length;
        nodes.push({ kind, orb, cost: orbs[orb].weight, ...extra });
        const from = lockBase(lock);
        let seen = 0;
        for (const { key, p } of outcomes) {
            if (++seen % 2048 === 0) yield;
            const s = stateIndex.get(from + key);
            if (s === undefined || !(p > 0)) continue;
            outcomePairs.push(s, p);
        }
        nodeEnds.push(outcomePairs.length);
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
    const lockHeld = (lock) => (lock >= 0 ? unit[labelOf(lock)] : 0);
    /** The classes a Focus reroll boosts from under a lock (a locked line's own class stays while it has others) */
    const focusClasses = (lock, requiredOnly) => {
        const slot = lock < 0 ? -1 : labelOf(lock) === 0 ? 0 : first[labelOf(lock) - 1] + 1;
        const labels = focusLabels(problem, slot, lock >= 0 ? gradeOf(lock) : 0, requiredOnly);
        return new Set([...labels].map((s) => classOf[s - 1]));
    };
    const lockJunk = (lock) => (lock >= 0 && labelOf(lock) === 0 ? 1 : 0);

    // Exchange and Attunement do not look at the lock, so a set of unlocked lines is worked out once for every lock
    const sharedOutcomes = (work) => {
        const known = new Map();
        return (s) => {
            const codes = stCodes[s];
            if (stLock[s] < 0) return work(codes);
            const key = codesKey(codes);
            let outcomes = known.get(key);
            if (!outcomes) known.set(key, (outcomes = work(codes)));
            return outcomes;
        };
    };
    // One Mutation choice per state and orb: its kept-line parts are a row of (node, weight) pairs
    const choiceState = [];
    const choiceOrb = [];
    const choicePairs = new PairList();
    const choiceEnds = [0];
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
                const draws = yield* drawLines(u, lockHeld(lock), lockJunk(lock), { cap: orb.cap });
                yield* addNode(
                    0,
                    o,
                    lock,
                    draws.map((d) => ({ key: codesKey(d.codes), p: d.p })),
                    { members }
                );
            }
        } else if (orb.mode === MODES.typesOnly) {
            const groups = new Map();
            for (let s = 0; s < S; s++) {
                if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
                const u = stCodes[s].length;
                if (u < orb.minUnlocked) continue;
                const lock = stLock[s];
                const boosted = focusClasses(lock, orb.requiredOnly);
                if (boosted.size === 0) continue;
                const grades = stCodes[s].map(gradeOf).sort((a, b) => a - b);
                const key = `${lock}|${grades.join(',')}`;
                if (!groups.has(key)) groups.set(key, { lock, grades, members: [] });
                groups.get(key).members.push(s);
            }
            let groupCount = 0;
            for (const { lock, grades, members } of groups.values()) {
                if (++groupCount % 64 === 0) yield;
                const draws = yield* drawLines(grades.length, lockHeld(lock), lockJunk(lock), {
                    grades,
                    focus: focusClasses(lock, orb.requiredOnly),
                });
                yield* addNode(
                    0,
                    o,
                    lock,
                    draws.map((d) => ({ key: codesKey(d.codes), p: d.p })),
                    { members }
                );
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
                    const key = `${o}|${lock}|${codesKey(kept)}`;
                    let nodeId = mutationNodes.get(key);
                    if (nodeId === undefined) {
                        const keptHeld = heldOf(kept, lock);
                        const keptJunk = kept.filter((c) => labelOf(c) === 0).length + lockJunk(lock);
                        const draws = yield* drawLines(take, keptHeld, keptJunk, { cap: orb.cap });
                        nodeId = yield* addNode(
                            2,
                            o,
                            lock,
                            draws.map((d) => ({
                                key: codesKey(d.codes.reduce((acc, c) => insertSorted(acc, c), kept)),
                                p: d.p,
                            }))
                        );
                        mutationNodes.set(key, nodeId);
                    }
                    parts.set(nodeId, (parts.get(nodeId) || 0) + 1 / picks.length);
                }
                for (const [nodeId, weight] of parts) choicePairs.push(nodeId, weight);
                choiceState.push(s);
                choiceOrb.push(o);
                choiceEnds.push(choicePairs.length);
            }
        } else if (orb.mode === MODES.permute) {
            const outcomesOf = sharedOutcomes((codes) => {
                const labels = codes.map(labelOf);
                const grades = codes.map(gradeOf);
                const orders = exchangeOrders(codes.length);
                const outcomes = new Map();
                for (const order of orders) {
                    const next = labels.map((label, i) => codeOf(label, grades[order[i]])).sort((a, b) => a - b);
                    const key = codesKey(next);
                    if (!outcomes.has(key)) outcomes.set(key, { key, p: 0 });
                    outcomes.get(key).p += 1 / orders.length;
                }
                return [...outcomes.values()];
            });
            for (let s = 0; s < S; s++) {
                if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
                if (stCodes[s].length < Math.max(2, orb.minUnlocked)) continue;
                yield* addNode(1, o, stLock[s], outcomesOf(s), { member: s });
            }
        } else if (orb.mode === MODES.gradeShift) {
            const same = Math.max(0, 1 - orb.down - orb.up);
            const top = Math.min(G, problem.maxGrade);
            const outcomesOf = sharedOutcomes((codes) => {
                let current = new Map([[0, { codes: [], key: 0, p: 1 }]]);
                for (const code of codes) {
                    const label = labelOf(code);
                    const grade = gradeOf(code);
                    const shifts = [
                        [codeOf(label, Math.max(1, grade - 1)), orb.down],
                        [code, same],
                        [codeOf(label, Math.min(top, grade + 1)), orb.up],
                    ];
                    const next = new Map();
                    for (const entry of current.values()) {
                        for (const [shifted, p] of shifts) {
                            if (!(p > 0)) continue;
                            const nextCodes = insertSorted(entry.codes, shifted);
                            const key = codesKey(nextCodes);
                            const found = next.get(key);
                            if (found) found.p += entry.p * p;
                            else next.set(key, { codes: nextCodes, key, p: 0 + entry.p * p });
                        }
                    }
                    current = next;
                }
                return [...current.values()];
            });
            for (let s = 0; s < S; s++) {
                if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
                if (stCodes[s].length < orb.minUnlocked) continue;
                yield* addNode(1, o, stLock[s], outcomesOf(s), { member: s });
            }
        }
        yield;
    }

    // Deterministic moves: lock a line (Binding Orb, replaces the old lock) and unlock (free)
    // One row per state; the value is the code locked, or -1 for the unlock
    const lockPairs = new PairList();
    const lockEnds = new Int32Array(S + 1);
    for (let s = 0; s < S; s++) {
        if ((s & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
        const codes = stCodes[s];
        const lock = stLock[s];
        if (binding) {
            for (let i = 0; i < codes.length; i++) {
                // Sorted: a line alike to the one before leads to the same state
                if (i > 0 && codes[i] === codes[i - 1]) continue;
                let rest = removeAt(codes, i);
                if (lock >= 0) rest = insertSorted(rest, lock);
                const target = stateIndex.get(keyOf(codes[i], rest));
                if (target !== undefined) lockPairs.push(target, codes[i]);
            }
        }
        if (lock >= 0) {
            const target = stateIndex.get(keyOf(-1, insertSorted(codes, lock)));
            if (target !== undefined) lockPairs.push(target, -1);
        }
        lockEnds[s + 1] = lockPairs.length;
    }
    const lockedFrom = yield* reversed(lockPairs, lockEnds, S);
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
            const draws = yield* drawLines(1, heldOf(codes, lock), junkHeld, { cap: freshCap });
            const lift = (c) => upper.classCode(labelOf(c), gradeOf(c));
            const lifted = codes.map(lift);
            const upperLock = lock >= 0 ? lift(lock) : -1;
            const out = [];
            let value = 0;
            let priced = 0;
            let mass = 0;
            for (const d of draws) {
                const code = d.codes[0];
                const t = upper.indexOfClasses(upperLock, [...lifted, lift(code)]);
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
    const nodeStart = Int32Array.from(nodeEnds);
    const { start: revStart, row: revNode, value: revChance } = yield* reversed(outcomePairs, nodeStart, S);
    yield;
    // Each node's running sums over its outcomes settled so far: chance × value, and chance
    const nodeN = new Float64Array(nodes.length);
    const nodeD = new Float64Array(nodes.length);
    const nodeDone = new Uint8Array(nodes.length);

    const offer = (s, value, type, arg) => {
        if (finalized[s] || !(value < best[s])) return;
        best[s] = value;
        bestType[s] = type;
        bestArg[s] = arg;
        heap.push(s, value);
    };
    // The choices each Mutation part belongs to, and each choice's own running sums (its orb's cost is in N already)
    const choiceStart = Int32Array.from(choiceEnds);
    const partOf = yield* reversed(choicePairs, choiceStart, nodes.length);
    const choiceN = Float64Array.from(choiceOrb, (o) => orbs[o].weight);
    const choiceD = new Float64Array(choiceOrb.length);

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
        for (let r = revStart[s]; r < revStart[s + 1]; r++) {
            const id = revNode[r];
            const p = revChance[r];
            const node = nodes[id];
            if (node.kind === 2) {
                const gain = p * value;
                const end = partOf.start[id + 1];
                for (let d = partOf.start[id]; d < end; d++) {
                    const choice = partOf.row[d];
                    const t = choiceState[choice];
                    if (finalized[t]) continue;
                    const weight = partOf.value[d];
                    choiceN[choice] += weight * gain;
                    choiceD[choice] += weight * p;
                    offer(t, (choiceN[choice] / choiceD[choice]) * MUTATION_TIE, 2, choice);
                }
                work += 2 * (end - partOf.start[id]);
                continue;
            }
            if (nodeDone[id]) continue;
            nodeN[id] += p * value;
            nodeD[id] += p;
            if (node.kind === 0) {
                heap.push(S + id, (node.cost + nodeN[id]) / nodeD[id]);
            } else if (!finalized[node.member]) {
                offer(node.member, (node.cost + nodeN[id]) / nodeD[id], 1, id);
            }
        }
        for (let r = lockedFrom.start[s]; r < lockedFrom.start[s + 1]; r++) {
            const code = lockedFrom.value[r];
            offer(lockedFrom.row[r], (code >= 0 ? binding.weight : 0) + value, code >= 0 ? 3 : 4, code);
        }
        work += 2 * (revStart[s + 1] - revStart[s]);
    };

    while (heap.size > 0) {
        const id = heap.pop();
        const value = heap.keys[id];
        if (!Number.isFinite(value)) break;
        if (id < S) {
            if (finalized[id]) continue;
            finalize(id, value, bestType[id], bestArg[id]);
        } else {
            if (nodeDone[id - S]) continue;
            nodeDone[id - S] = 1;
            for (const s of nodes[id - S].members) {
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

    // ---- What a state told to unlock could do by rerolling as it stands, for "keeping the lock costs more" ----
    // Worked out for those states alone (nothing else shows it); Infinity elsewhere
    const rerollValue = new Float64Array(S).fill(Infinity);
    const outcomesOfNode = (id, weight = 1) => [outcomePairs, nodeStart[id], nodeStart[id + 1], weight];
    const stayLocked = (s, value) => {
        if (value < rerollValue[s]) rerollValue[s] = value;
    };
    for (let id = 0; id < nodes.length; id++) {
        if ((id & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
        const node = nodes[id];
        if (node.kind === 0) {
            const unlocking = node.members.filter((s) => actType[s] === 4);
            if (unlocking.length === 0) continue;
            const value = fixedPoint(V, node.cost, [outcomesOfNode(id)]);
            for (const s of unlocking) stayLocked(s, value);
        } else if (node.kind === 1 && actType[node.member] === 4) {
            stayLocked(node.member, fixedPoint(V, node.cost, [outcomesOfNode(id)]));
        }
    }
    for (let choice = 0; choice < choiceState.length; choice++) {
        if ((choice & STATE_YIELD_MASK) === STATE_YIELD_MASK) yield;
        if (actType[choiceState[choice]] !== 4) continue;
        const lists = [];
        for (let d = choiceStart[choice]; d < choiceStart[choice + 1]; d++) {
            lists.push(outcomesOfNode(choicePairs.a[d], choicePairs.b[d]));
        }
        stayLocked(choiceState[choice], fixedPoint(V, orbs[choiceOrb[choice]].weight, lists));
    }

    yield;
    // The orb behind each state's chosen reroll
    const actOrb = new Int8Array(S).fill(-1);
    for (let s = 0; s < S; s++) {
        if (actType[s] === 1) actOrb[s] = nodes[actArg[s]].orb;
        else if (actType[s] === 2) actOrb[s] = choiceOrb[actArg[s]];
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
    const NE = new Float64Array(nodes.length * K);
    yield;
    const DE = new Float64Array(nodes.length);
    // Per state, for the chosen reroll: the chance one roll is worth keeping (P(better)), and the classes (bit
    // label) that every such roll carries whole: as its lines are alike, a line of a class that every one of them
    // carries beyond the lines kept means every line of the class. Both are read at the state's own step, before later states count.
    const keepChance = new Float32Array(S);
    const keepMask = new Int16Array(S);
    const NM = new Int16Array(nodes.length).fill(-1);
    // The same two over the outcomes cheaper than the last value counted: a roll worth exactly what the talisman is
    // worth now is not one to keep it for, and which equal-valued states were counted first is chance
    const lastValue = new Float64Array(nodes.length).fill(-1);
    const chanceBelow = new Float64Array(nodes.length);
    const maskBelow = new Int16Array(nodes.length).fill(-1);
    const isTie = (nodeId, value) => value <= lastValue[nodeId] * (1 + VALUE_TIE);
    const betterChance = (nodeId, value) => (isTie(nodeId, value) ? chanceBelow[nodeId] : DE[nodeId]);
    const betterMask = (nodeId, value) => (isTie(nodeId, value) ? maskBelow[nodeId] : NM[nodeId]);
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
                for (let k = 0; k < K; k++) E[base + k] = (NE[arg * K + k] + (k === node.orb ? 1 : 0)) / DE[arg];
                keepChance[s] = betterChance(arg, V[s]);
                keepMask[s] = betterMask(arg, V[s]);
            } else if (type === 2) {
                let den = 0;
                let mask = -1;
                let better = 0;
                const num = new Float64Array(K);
                num[choiceOrb[arg]] = 1;
                for (let d = choiceStart[arg]; d < choiceStart[arg + 1]; d++) {
                    const nodeId = choicePairs.a[d];
                    const weight = choicePairs.b[d];
                    den += weight * DE[nodeId];
                    better += weight * betterChance(nodeId, V[s]);
                    mask &= betterMask(nodeId, V[s]);
                    for (let k = 0; k < K; k++) num[k] += weight * NE[nodeId * K + k];
                }
                for (let k = 0; k < K; k++) E[base + k] = num[k] / den;
                keepChance[s] = better;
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
            const outcomeMask = wholeMaskOf(stCodes[s], stLock[s]);
            for (let r = revStart[s]; r < revStart[s + 1]; r++) {
                const nodeId = revNode[r];
                const p = revChance[r];
                if (!isTie(nodeId, V[s])) {
                    chanceBelow[nodeId] = DE[nodeId];
                    maskBelow[nodeId] = NM[nodeId];
                    lastValue[nodeId] = V[s];
                }
                DE[nodeId] += p;
                NM[nodeId] &= outcomeMask;
                for (let k = 0; k < K; k++) NE[nodeId * K + k] += p * E[s * K + k];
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
    // Outside the solve a label is a wanted slot; states are kept by class, so the lookups map one to the other
    const { sizes, classOf } = wantedClasses(problem.wanted);
    const classCode = (label, grade) => label * G + (Math.min(Math.max(grade, 1), G) - 1);
    const toClass = (code) => {
        const slot = Math.floor(code / G);
        return slot > 0 ? classOf[slot - 1] * G + (code % G) : code;
    };
    const indexOfClasses = (lock, codes) =>
        stateIndex.get(
            keyOf(
                lock,
                [...codes].sort((a, b) => a - b)
            )
        );
    const C = (sizes.length + 1) * G;
    const { keyOf } = stateKeys(problem.n, C);
    const K = parts.orbHrids.length;
    return {
        ...parts,
        stateCount: parts.V.length,
        /** @returns {ArrayLike<number>} expected counts per slot from a state (with unpriced adds where needed) */
        countsOf: (index) => parts.EU.get(index) || parts.E.subarray(index * K, index * K + K),
        /** @returns {number|undefined} state index of a compressed state */
        indexOf: (lock, codes) => indexOfClasses(lock >= 0 ? toClass(lock) : lock, codes.map(toClass)),
        codeOf: classCode,
        /** The class code of a slot code: what a state's lock move names */
        toClass,
        /** For the layer below, which speaks in classes already */
        classCode,
        indexOfClasses,
        labelOf: (code) => Math.floor(code / G),
        gradeOf: (code) => (code % G) + 1,
    };
}

/**
 * A solution as plain data, to cross from a worker: the lookup functions go, and the state lookup becomes its keys.
 * Its big arrays belong to `transfer`, so handing them over copies nothing (and empties them on this side).
 * @param {Object} solution
 * @returns {{packed: Object, transfer: ArrayBuffer[]}}
 */
export function packSolution(solution) {
    const buffers = new Set();
    const pack = (layer) => {
        const plain = {};
        for (const [name, value] of Object.entries(layer)) {
            if (typeof value === 'function' || name === 'stateIndex' || name === 'upper') continue;
            plain[name] = value;
            if (ArrayBuffer.isView(value)) buffers.add(value.buffer);
        }
        // States are numbered in the order their keys rise, so the keys alone are the lookup
        plain.stateKeyList = Float64Array.from(layer.stateIndex.keys());
        buffers.add(plain.stateKeyList.buffer);
        if (layer.upper) plain.upper = pack(layer.upper);
        return plain;
    };
    const packed = pack(solution);
    return { packed, transfer: [...buffers] };
}

/**
 * The solution {@link packSolution} packed, with its lookups back.
 * @param {Object} packed
 * @returns {Object}
 */
export function unpackSolution(packed) {
    const { stateKeyList: keys, upper, ...parts } = packed;
    const stateIndex = {
        get(key) {
            let low = 0;
            let high = keys.length - 1;
            while (low <= high) {
                const middle = (low + high) >> 1;
                if (keys[middle] === key) return middle;
                if (keys[middle] < key) low = middle + 1;
                else high = middle - 1;
            }
            return undefined;
        },
    };
    return makeSolution({ ...parts, stateIndex, ...(upper ? { upper: unpackSolution(upper) } : {}) });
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
 * @param {{count: number, grade: number}|null} [highInput] - How many of them at a higher grade
 * @returns {boolean}
 */
export function meetsTarget(modifiers, targets, need, highInput = null) {
    const { pool, need: wantedCount, high } = normalizeTarget(targets, need, highInput);
    if (pool.length === 0) return false;
    const holds = (t, grade) =>
        (modifiers || []).some((mod) => mod.hrid === t.hrid && mod.grade >= Math.max(t.minGrade, grade));
    if (pool.some((t) => t.required === true && !holds(t, 0))) return false;
    if (high && pool.filter((t) => holds(t, high.grade)).length < high.count) return false;
    return pool.filter((t) => holds(t, 0)).length >= wantedCount;
}

/**
 * The value of rerolling from a state with one orb and keeping the better roll each time:
 * the least x with x = cost + Σ p·min(x, V(s')), over ranges of outcome pairs (state, p) with a weight each.
 */
function fixedPoint(V, cost, lists) {
    // Keep every outcome, then only those cheaper than the answer so far, until none drops out: a few plain passes,
    // each no higher than the one before, where sorting every outcome was a fifth of a large solve
    let best = Infinity;
    let kept = -1;
    for (;;) {
        let num = cost;
        let den = 0;
        let count = 0;
        for (const [pairs, from, to, weight] of lists) {
            for (let r = from; r < to; r++) {
                const value = V[pairs.a[r]];
                if (!(value < best)) continue;
                const p = pairs.b[r] * weight;
                num += p * value;
                den += p;
                count++;
            }
        }
        if (count === kept || !(den > 0)) return best;
        kept = count;
        best = Math.min(best, num / den);
    }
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
    // Part of what was solved, so the solution carries it
    const { high = null } = solution.problem;

    if (pending && pending.length > 0) {
        // Hard rule: a pending result that meets the target is always taken
        if (meetsTarget(pending, targets, need, high)) return { status: 'accept', value: 0, counts: {}, met: true };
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
        if (meetsTarget(modifiers, targets, need, high) || keep <= take) {
            return { status: 'discard', value: keep, counts: countsAt(solution, current), otherValue: take };
        }
        return { status: 'accept', value: take, counts: countsAt(solution, next), otherValue: keep };
    }

    // Hard rule: a met target recommends nothing
    if (meetsTarget(modifiers, targets, need, high)) return { status: 'met', value: 0, counts: {} };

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
                lockCode >= 0 ? solution.gradeOf(lockCode) : 0,
                orb.requiredOnly
            );
            if (orb.requiredOnly) move.requiredOnly = true;
            move.focusHrids = wanted.filter((_, i) => boosted.has(i + 1)).map((w) => w.hrid);
        }
        // A line that meets its slot is rerolled unlocked only when locking it is shown to cost more
        // How often a roll is worth keeping; the line is named only when every keeper carries one the talisman lacks
        const have = new Set(lineCodes.map(solution.labelOf));
        const whole = solution.keepMask[index];
        const { classOf } = wantedClasses(wanted);
        const common = wanted.filter((_, i) => whole & (1 << classOf[i]) && !have.has(i + 1)).map((w) => w.hrid);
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
        const line = lineCodes.findIndex((code, i) => solution.toClass(code) === arg && i !== lockIndex);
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
