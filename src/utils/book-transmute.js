/**
 * Getting a book by transmuting something else
 *
 * Some ability books are in another item's transmute drop table (Frenzy drops from Elusiveness, Provoke,
 * Spike Shell and Vampirism, 20% each). So a book can be bought, or made by buying one of those and
 * transmuting it. This is the arithmetic for the second way; the Item Dictionary calculator draws it.
 *
 * ## One attempt, per source item
 *
 * A source item is consumed whether the attempt succeeds or not (a failure still eats the input). On success
 * it rolls the table: each entry drops with `dropRate`, in `minCount..maxCount` copies (the mean, `count`, is
 * all the expectation needs). With p the effective success rate for this character (alchemy level, tea,
 * catalyst), r a table rate and c its mean count:
 *
 *   a = p * r_target * c_target    target books per attempt
 *   b = p * r_self   * c_self      the source itself coming back, per attempt (0 when its table does not hold it)
 *   side_j = p * r_j * c_j         every other drop, per attempt
 *
 * ## Re-transmuting what comes back
 *
 * A returned copy of the source is transmuted again rather than sold. Buying N source items runs A attempts,
 * and A = N + b*A (each attempt uses one item and returns b on average), so A = N / (1 - b) and the books made
 * are a*A. Source items bought per target book:
 *
 *   E = (1 - b) / a            (Elusiveness at p = 0.5: (1 - 0.1) / 0.1 = 9)
 *
 * and attempts per target book are 1 / a (10 there), which is what the coin fee, catalyst and tea are
 * multiplied by. Side drops per target book are side_j / a, to be sold.
 *
 * ## Retransmuting the other drops too
 *
 * Every other drop is Sold, Kept or Retransmuted (the choices of the Alchemy Lookup). A Retransmuted drop is
 * fed back as another source, so with the set R of books being transmuted (the source, plus each drop marked
 * Retransmute that can itself make the target) one copy of book i yields
 *
 *   f_i = a_i + sum over k in R of q_ik * f_k        q_ik = p_i * r_ik * c_ik
 *
 * target books, a linear system (I - Q) f = a solved here by elimination. The same matrix gives the attempts
 * per copy (n_i = 1 + sum q_ik n_k), the fees (K_i = fee_i + sum q_ik K_k) and every Sold or Kept drop j
 * (h_ij = q_ij + sum q_ik h_kj). Per target book: 1 / f_S source items, n_S / f_S attempts, K_S / f_S in fees
 * and h_Sj / f_S of drop j. When every other drop is retransmuted in a group of equal 20% tables at p = 0.5
 * (Frenzy's), f = 0.1 / (1 - 0.4) = 1/6: six inputs per book, against nine when the others are sold. That is
 * p * r_t / (1 - p * (1 - r_t)) with r_t the target's rate, the closed form of the symmetric case.
 *
 * ## How lucky
 *
 * Self returns do not use up an item, so only the other attempts count: each is a target with probability
 * q = a / (1 - b), and the items bought for N books is the number of such attempts up to the Nth target (a
 * negative binomial: mean N / q, which is E * N). The range is a seeded simulation of the real process (so
 * counts above 1 and a table that does not sum to 1 are covered too); past `SIMULATE_MAX_BOOKS` books the
 * per-book spread is simulated once and the sum treated as normal, which is what a sum of that many
 * independent per-book costs is. Only the spread is sampled there, around the exact E * N. A sampled mean's
 * error grows with N while the spread grows with its square root, so on a big order it would move the whole range
 * off the expected count.
 */

/** Books above which the range comes from one simulated book and a normal sum rather than N simulated books */
export const SIMULATE_MAX_BOOKS = 300;
/** Trials in a simulated range */
export const DEFAULT_TRIALS = 2000;
/**
 * Simulated attempts one range may draw in all, so one call stays near 35 ms (about 15M attempts a second). A big
 * order has its trials cut to fit; a very rare route (an energy drink at 0.007% a success, some 14,000 attempts an
 * item) cannot fit the fewest trials even for one item, and gets no range
 */
export const RANGE_ATTEMPT_BUDGET = 500_000;
/** Fewest trials a range is drawn from; with fewer it is left out */
const MIN_TRIALS = 200;
/** Wall time one range may take: the attempt budget assumes a fast machine and a short chain */
export const RANGE_TIME_LIMIT_MS = 60;
/** Trials between clock reads */
const CLOCK_EVERY = 8;
/** @returns {number} */
function defaultClock() {
    return globalThis.performance?.now ? globalThis.performance.now() : Date.now();
}
/** Hard stop for one trial's attempts, so a near-impossible table cannot hang the panel */
const MAX_ATTEMPTS_PER_TRIAL = 2_000_000;
/** z of the 10th and 90th percentile of a normal */
const Z_90 = 1.2815515655446004;

/**
 * Mean copies per success of a drop table entry.
 * @param {Object} drop - A `transmuteDropTable` entry
 * @returns {number}
 */
function meanCount(drop) {
    const min = Number(drop?.minCount);
    const max = Number(drop?.maxCount);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) return (min + max) / 2;
    const count = Number(drop?.count);
    return Number.isFinite(count) && count > 0 ? count : 1;
}

/** The target index of the item map it was built from: one walk of the map, then lookups */
let targetIndex = { map: null, byTarget: new Map() };

/**
 * Every item some other item transmutes into, with the items that do (in item map order). An item that cannot
 * succeed (no success rate) is no source, and an item's own return is not a way to make it.
 *
 * Memoized on the map object, so the tooltip, every breakdown line and the picker share one walk; a replaced
 * map is walked again. Every copy of this module builds the same index from the same map.
 * @param {Object} itemDetailMap - The game's item map
 * @returns {Map<string, string[]>} target hrid -> source hrids
 */
export function transmuteTargetIndex(itemDetailMap) {
    if (!itemDetailMap) return new Map();
    if (targetIndex.map === itemDetailMap) return targetIndex.byTarget;
    const byTarget = new Map();
    for (const [hrid, details] of Object.entries(itemDetailMap)) {
        const alchemy = details?.alchemyDetail;
        const table = alchemy?.transmuteDropTable;
        if (!Array.isArray(table) || !(Number(alchemy.transmuteSuccessRate) > 0)) continue;
        for (const drop of table) {
            const target = drop?.itemHrid;
            if (!target || target === hrid || !(Number(drop.dropRate) > 0)) continue;
            if (!byTarget.has(target)) byTarget.set(target, []);
            const list = byTarget.get(target);
            if (!list.includes(hrid)) list.push(hrid);
        }
    }
    targetIndex = { map: itemDetailMap, byTarget };
    return byTarget;
}

/** target hrid -> every item whose transmute drop table holds it, for one item map (rebuilt when the map changes) */
let sourcesIndex = { map: null, byTarget: null };

/**
 * Every item that can transmute into each item, from the game's drop tables.
 * @param {Object} itemDetailMap - Game item map
 * @returns {Map<string, Set<string>>}
 */
function transmuteSourcesByTarget(itemDetailMap) {
    if (sourcesIndex.map === itemDetailMap) return sourcesIndex.byTarget;
    const byTarget = new Map();
    for (const [hrid, details] of Object.entries(itemDetailMap)) {
        for (const entry of details?.alchemyDetail?.transmuteDropTable || []) {
            if (!entry?.itemHrid) continue;
            if (!byTarget.has(entry.itemHrid)) byTarget.set(entry.itemHrid, new Set());
            byTarget.get(entry.itemHrid).add(hrid);
        }
    }
    sourcesIndex = { map: itemDetailMap, byTarget };
    return byTarget;
}

/**
 * The item a "Transmuted From" list belongs to, from the list itself: the one item whose sources in the
 * game data are exactly the items listed. For a game running in another language, where the title does
 * not name an item in English.
 * @param {Array<string>} sourceHrids - The items the list shows
 * @param {Object} itemDetailMap - Game item map
 * @returns {string|null} null unless exactly one item fits
 */
export function inferTransmuteTarget(sourceHrids, itemDetailMap) {
    if (!sourceHrids.length || !itemDetailMap) return null;
    const listed = new Set(sourceHrids);
    const matches = [];
    for (const [target, sources] of transmuteSourcesByTarget(itemDetailMap)) {
        if (sources.size !== listed.size) continue;
        if ([...listed].every((hrid) => sources.has(hrid))) matches.push(target);
    }
    return matches.length === 1 ? matches[0] : null;
}

/**
 * Every item whose transmute drop table holds an item, other than the item itself.
 * @param {string} targetHrid - The item wanted (an ability book, an essence, a philosopher's stone...)
 * @param {Object} itemDetailMap - The game's item map
 * @returns {Array<{hrid: string, name: string, baseSuccessRate: number, bulkMultiplier: number, table: Array}>}
 *   Sorted by most targets per attempt first; an item that cannot succeed is left out
 */
export function transmuteSourcesOf(targetHrid, itemDetailMap) {
    const sources = [];
    for (const hrid of transmuteTargetIndex(itemDetailMap).get(targetHrid) || []) {
        const details = itemDetailMap[hrid];
        const alchemy = details.alchemyDetail;
        const table = alchemy.transmuteDropTable;
        sources.push({
            hrid,
            name: details.name || hrid.split('/').pop(),
            baseSuccessRate: Number(alchemy.transmuteSuccessRate),
            bulkMultiplier: Number(alchemy.bulkMultiplier) || 1,
            table,
        });
    }
    const perAttempt = (source) =>
        source.table
            .filter((drop) => drop.itemHrid === targetHrid)
            .reduce((sum, drop) => sum + Number(drop.dropRate || 0) * meanCount(drop), 0) * source.baseSuccessRate;
    return sources.sort((x, y) => perAttempt(y) - perAttempt(x) || x.hrid.localeCompare(y.hrid));
}

/**
 * Whether the "Get it by transmuting" calculator covers an item: any item that some other item transmutes into
 * (an ability book, an essence, a philosopher's stone). The dictionary draws it for a book only while the player
 * is below the ability's cap, which this cannot know, so a pointer to it is a hint, not a promise.
 * @param {string} itemHrid
 * @param {Object} itemDetailMap - The game's item map
 * @returns {boolean}
 */
export function coveredByTransmuteCalculator(itemHrid, itemDetailMap) {
    if (!itemHrid || !itemDetailMap?.[itemHrid]) return false;
    return (transmuteTargetIndex(itemDetailMap).get(itemHrid)?.length || 0) > 0;
}

/**
 * Every item the calculator covers, by name.
 * @param {Object} itemDetailMap - The game's item map
 * @returns {Array<{hrid: string, name: string}>} Sorted by name, then hrid; an hrid with no item details is left out
 */
export function coveredTransmuteTargets(itemDetailMap) {
    const list = [];
    for (const hrid of transmuteTargetIndex(itemDetailMap).keys()) {
        const details = itemDetailMap[hrid];
        if (!details) continue;
        list.push({ hrid, name: details.name || hrid.split('/').pop() });
    }
    return list.sort((x, y) => x.name.localeCompare(y.name) || x.hrid.localeCompare(y.hrid));
}

/**
 * What transmuting one source item gives, per target book.
 *
 * @param {Object} input
 * @param {number} input.successRate - Effective success rate p, 0..1 (alchemy level, tea and catalyst included)
 * @param {Array} input.table - The source's `transmuteDropTable`
 * @param {string} input.sourceHrid - The item transmuted
 * @param {string} input.targetHrid - The book wanted
 * @returns {{perAttempt: number, selfPerAttempt: number, sourceItemsPerBook: number, attemptsPerBook: number,
 *   sides: Array<{itemHrid: string, perAttempt: number, perBook: number}>}|null} Null when the target cannot
 *   drop, or the source returns itself at least once per attempt (nothing is ever used up)
 */
export function transmutePlan({ successRate, table, sourceHrid, targetHrid }) {
    const p = Number(successRate);
    if (!(p > 0) || !Array.isArray(table)) return null;

    let a = 0;
    let b = 0;
    const sideTotals = new Map();
    for (const drop of table) {
        if (!drop?.itemHrid) continue;
        const rate = p * Number(drop.dropRate || 0) * meanCount(drop);
        if (!(rate > 0)) continue;
        if (drop.itemHrid === targetHrid) a += rate;
        else if (drop.itemHrid === sourceHrid) b += rate;
        else sideTotals.set(drop.itemHrid, (sideTotals.get(drop.itemHrid) || 0) + rate);
    }
    if (!(a > 0) || !(b < 1)) return null;

    return {
        perAttempt: a,
        selfPerAttempt: b,
        sourceItemsPerBook: (1 - b) / a,
        attemptsPerBook: 1 / a,
        sides: [...sideTotals].map(([itemHrid, perAttempt]) => ({ itemHrid, perAttempt, perBook: perAttempt / a })),
    };
}

/**
 * Solve A x = b for several right-hand sides by Gauss-Jordan elimination with partial pivoting.
 * @param {number[][]} a - n x n
 * @param {number[][]} columns - Each a right-hand side of length n
 * @returns {number[][]|null} One solution per right-hand side, or null for a singular system
 */
function solveSystem(a, columns) {
    const n = a.length;
    const m = a.map((row, i) => [...row, ...columns.map((col) => col[i])]);
    for (let col = 0; col < n; col++) {
        let pivot = col;
        for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
        if (Math.abs(m[pivot][col]) < 1e-12) return null;
        [m[col], m[pivot]] = [m[pivot], m[col]];
        const div = m[col][col];
        for (let c = col; c < m[col].length; c++) m[col][c] /= div;
        for (let r = 0; r < n; r++) {
            if (r === col) continue;
            const factor = m[r][col];
            if (factor === 0) continue;
            for (let c = col; c < m[r].length; c++) m[r][c] -= factor * m[col][c];
        }
    }
    return columns.map((_, k) => m.map((row) => row[n + k]));
}

/**
 * What buying the source and transmuting it gives per target book, when some other drops are transmuted again.
 *
 * @param {Object} input
 * @param {string} input.sourceHrid - The item bought
 * @param {string} input.targetHrid - The book wanted
 * @param {Object<string, {successRate: number, table: Array, perAttemptCost?: number}>|Map} input.members -
 *   Every book that may be transmuted: its effective success rate, drop table, fees per attempt and, for the
 *   time figure, `hoursPerAttempt` (one item's share of an action)
 * @param {Iterable<string>} [input.retransmute] - Members, other than the source, whose copies are transmuted
 *   again. The source's own returned copies always are. A name that is not a member is ignored
 * @returns {{sourceItemsPerBook: number, attemptsPerBook: number, attemptsByMember: number[], runningCostPerBook: number,
 *   selfPerAttempt: number, perAttempt: number, transmuted: string[],
 *   sides: Array<{itemHrid: string, perBook: number}>}|null} Null when the source cannot make the book, or the
 *   chain never uses anything up. `sides` are the drops that are neither transmuted again nor the book
 */
export function chainPlan({ sourceHrid, targetHrid, members, retransmute = [] }) {
    const get = (hrid) => (members instanceof Map ? members.get(hrid) : members?.[hrid]);
    const source = get(sourceHrid);
    if (!source || !(Number(source.successRate) > 0)) return null;
    const wanted = new Set(
        [...retransmute].filter((hrid) => hrid !== sourceHrid && hrid !== targetHrid && Boolean(get(hrid)))
    );
    // Only the members the source can reach through retransmuted drops: one it never drops changes nothing, and
    // with a hundred sources a full system would be solved for every one of them
    const ids = [sourceHrid];
    for (let i = 0; i < ids.length; i++) {
        for (const drop of get(ids[i]).table || []) {
            const hrid = drop?.itemHrid;
            if (wanted.has(hrid) && !ids.includes(hrid) && Number(drop.dropRate) > 0) ids.push(hrid);
        }
    }
    const index = new Map(ids.map((hrid, i) => [hrid, i]));
    const n = ids.length;

    const q = ids.map(() => Array(n).fill(0));
    const a = Array(n).fill(0);
    const fee = ids.map((hrid) => Number(get(hrid).perAttemptCost) || 0);
    const hours = ids.map((hrid) => Number(get(hrid).hoursPerAttempt) || 0);
    /** side drop -> per-copy rate by member */
    const sideRates = new Map();
    ids.forEach((hrid, i) => {
        const member = get(hrid);
        const p = Number(member.successRate) || 0;
        for (const drop of member.table || []) {
            if (!drop?.itemHrid) continue;
            const rate = p * Number(drop.dropRate || 0) * meanCount(drop);
            if (!(rate > 0)) continue;
            if (drop.itemHrid === targetHrid) a[i] += rate;
            else if (index.has(drop.itemHrid)) q[i][index.get(drop.itemHrid)] += rate;
            else {
                if (!sideRates.has(drop.itemHrid)) sideRates.set(drop.itemHrid, Array(n).fill(0));
                sideRates.get(drop.itemHrid)[i] += rate;
            }
        }
    });
    if (!a.some((v) => v > 0)) return null;

    const matrix = ids.map((_, i) => ids.map((__, k) => (i === k ? 1 : 0) - q[i][k]));
    const sideHrids = [...sideRates.keys()];
    const solved = solveSystem(matrix, [
        a,
        Array(n).fill(1),
        fee,
        hours,
        // Attempts on each member alone: a unit column per member
        ...ids.map((_, j) => ids.map((__, i) => (i === j ? 1 : 0))),
        ...sideHrids.map((hrid) => sideRates.get(hrid)),
    ]);
    if (!solved) return null;
    const [f, attempts, costs, timeHours, ...rest] = solved;
    const byMember = rest.slice(0, n);
    const sideSolved = rest.slice(n);
    if (!(f[0] > 1e-12)) return null;

    return {
        sourceItemsPerBook: 1 / f[0],
        attemptsPerBook: attempts[0] / f[0],
        // Of those, the attempts on each member (the source first), in `transmuted` order
        attemptsByMember: byMember.map((column) => column[0] / f[0]),
        runningCostPerBook: costs[0] / f[0],
        hoursPerBook: timeHours[0] / f[0],
        selfPerAttempt: q[0][0],
        perAttempt: a[0],
        transmuted: ids,
        sides: sideHrids.map((itemHrid, j) => ({ itemHrid, perBook: sideSolved[j][0] / f[0] })),
    };
}

/**
 * A small seeded generator, so a range is the same on every draw and in every test.
 * @param {number} seed
 * @returns {() => number} Uniform in [0, 1)
 */
export function seededRandom(seed) {
    let state = seed >>> 0 || 1;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Buy source items, transmute them (and the returned copies and any retransmuted drops), until `books` targets exist.
 * @returns {number|null} Source items bought, or null if the trial ran past its attempt cap
 */
function simulateOnce({ members, order, sourceHrid, targetHrid, books, random }) {
    const inventory = new Map(order.map((hrid) => [hrid, 0]));
    let bought = 0;
    let made = 0;
    let attempts = 0;
    while (made < books) {
        if (++attempts > MAX_ATTEMPTS_PER_TRIAL) return null;
        let hrid = order.find((h) => inventory.get(h) > 0);
        if (!hrid) {
            bought++;
            hrid = sourceHrid;
            inventory.set(sourceHrid, 1);
        }
        inventory.set(hrid, inventory.get(hrid) - 1);
        const member = members.get(hrid);
        if (random() >= member.successRate) continue;
        let roll = random();
        for (const drop of member.table) {
            const rate = Number(drop?.dropRate || 0);
            if (roll >= rate) {
                roll -= rate;
                continue;
            }
            const min = Number.isFinite(Number(drop.minCount)) ? Number(drop.minCount) : meanCount(drop);
            const max = Number.isFinite(Number(drop.maxCount)) ? Number(drop.maxCount) : min;
            const count = min + Math.floor(random() * (max - min + 1));
            if (drop.itemHrid === targetHrid) made += count;
            else if (inventory.has(drop.itemHrid)) inventory.set(drop.itemHrid, inventory.get(drop.itemHrid) + count);
            break;
        }
    }
    return bought;
}

/**
 * The p-quantile of a sorted list.
 * @param {number[]} sorted
 * @param {number} p - 0..1
 * @returns {number}
 */
function quantile(sorted, p) {
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

/**
 * Whether a route is too rare for a range: even the fewest trials of one target would exceed the attempt budget.
 * @param {number} attemptsPerTarget - From `chainPlan`'s `attemptsPerBook`
 * @returns {boolean}
 */
export function tooRareForRange(attemptsPerTarget) {
    return Math.floor(RANGE_ATTEMPT_BUDGET / Math.max(1, attemptsPerTarget)) < MIN_TRIALS;
}

/**
 * The spread of source items bought for a number of target books: its 10th and 90th percentile.
 *
 * @param {Object} input
 * @param {number} [input.successRate] - Effective success rate p of the source (when `members` is not given)
 * @param {Array} [input.table] - The source's drop table (when `members` is not given)
 * @param {Map|Object} [input.members] - Every book transmuted, as for {@link chainPlan}: `{successRate, table}`
 * @param {Iterable<string>} [input.retransmute] - Members besides the source whose copies are transmuted again
 * @param {string} input.sourceHrid
 * @param {string} input.targetHrid
 * @param {number} input.books - Target books wanted (whole)
 * @param {number} [input.seed=1] - Generator seed
 * @param {number} [input.trials=DEFAULT_TRIALS]
 * @param {number} [input.timeLimitMs=RANGE_TIME_LIMIT_MS] - Wall time one call may take: a slower machine samples
 *   fewer trials, and one that cannot reach the fewest gets no range
 * @param {Function} [input.now] - The clock, in ms (a test's seam)
 * @returns {{low: number, high: number, median: number}|null} Whole source items; null for no books, a
 *   table that cannot make the book, or too few trials in the time
 */
export function sourceItemRange({
    successRate,
    table,
    members: given,
    retransmute: retransmuteInput = [],
    sourceHrid,
    targetHrid,
    books,
    seed = 1,
    trials = DEFAULT_TRIALS,
    timeLimitMs = RANGE_TIME_LIMIT_MS,
    now = defaultClock,
}) {
    const deadline = now() + timeLimitMs;
    const retransmute = [...retransmuteInput];
    const wanted = Math.ceil(Number(books));
    const all =
        given instanceof Map ? given : new Map(Object.entries(given || { [sourceHrid]: { successRate, table } }));
    const root = all.get(sourceHrid);
    if (!(wanted > 0) || !(Number(root?.successRate) > 0)) return null;
    const plan = chainPlan({ sourceHrid, targetHrid, members: all, retransmute });
    if (!plan) return null;
    // Attempts drawn per trial for one target, on average: the budget divides by it
    const perTarget = Math.max(1, plan.attemptsPerBook);
    const order = [sourceHrid, ...[...retransmute].filter((h) => h !== sourceHrid && h !== targetHrid && all.has(h))];
    const members = new Map(order.map((h) => [h, all.get(h)]));
    const random = seededRandom(seed);
    const expectedTotal = plan.sourceItemsPerBook * wanted;
    const args = { members, order, sourceHrid, targetHrid, random };

    const sample = (count, n) => {
        const results = [];
        for (let i = 0; i < n; i++) {
            // The clock is read every few trials; out of time, what was sampled stands
            if (i % CLOCK_EVERY === 0 && i > 0 && now() > deadline) break;
            const bought = simulateOnce({ ...args, books: count });
            if (bought !== null) results.push(bought);
        }
        return results.sort((x, y) => x - y);
    };

    // Whole runs of N targets, when the budget allows enough of them
    const wholeTrials = Math.min(trials, Math.floor(RANGE_ATTEMPT_BUDGET / (wanted * perTarget)));
    if (wanted <= SIMULATE_MAX_BOOKS && wholeTrials >= Math.min(trials, MIN_TRIALS)) {
        const results = sample(wanted, wholeTrials);
        if (results.length < Math.min(wholeTrials, MIN_TRIALS)) return null;
        return { low: quantile(results, 0.1), median: quantile(results, 0.5), high: quantile(results, 0.9) };
    }

    // A target that only ever drops one at a time: one target's cost is the unit, and N of them add up to a normal
    // (no surplus to lose, and a rare target is sampled per target rather than per mostly-empty input)
    const singles = [...members.values()].every((member) =>
        (member.table || []).every((d) => d?.itemHrid !== targetHrid || Number(d.maxCount ?? meanCount(d)) <= 1)
    );
    if (singles) {
        const oneTrials = Math.min(Math.max(trials, 4000), Math.floor(RANGE_ATTEMPT_BUDGET / perTarget));
        if (oneTrials < MIN_TRIALS) return null;
        const one = sample(1, oneTrials);
        if (one.length < MIN_TRIALS) return null;
        const oneMean = one.reduce((sum, v) => sum + v, 0) / one.length;
        const oneVariance = one.reduce((sum, v) => sum + (v - oneMean) ** 2, 0) / one.length;
        const oneSpread = Math.sqrt(oneVariance * wanted);
        return {
            low: Math.max(1, Math.round(expectedTotal - Z_90 * oneSpread)),
            median: Math.round(expectedTotal),
            high: Math.round(expectedTotal + Z_90 * oneSpread),
        };
    }

    // A drop worth many targets at once (800 Star Fragments): one bought input is the unit. Each one, with every
    // copy it leads to, yields some targets, surplus kept; an order needs inputs until their yields reach N
    const attemptsPerInput = Math.max(1, plan.attemptsPerBook / plan.sourceItemsPerBook);
    const inputTrials = Math.min(Math.max(trials, 4000), Math.floor(RANGE_ATTEMPT_BUDGET / attemptsPerInput));
    if (inputTrials < MIN_TRIALS) return null;
    const yields = [];
    for (let i = 0; i < inputTrials; i++) {
        if (i % CLOCK_EVERY === 0 && i > 0 && now() > deadline) break;
        const made = simulateInput(args);
        if (made !== null) yields.push(made);
    }
    if (yields.length < MIN_TRIALS) return null;
    const mean = yields.reduce((sum, v) => sum + v, 0) / yields.length;
    if (!(mean > 0)) return null;
    const expectedInputs = wanted / mean;
    // Few inputs per order: draw whole orders from the sampled yields, so a drop worth many targets keeps its surplus
    if (expectedInputs * trials <= RANGE_ATTEMPT_BUDGET * 4) {
        const results = [];
        for (let t = 0; t < trials; t++) {
            let made = 0;
            let bought = 0;
            while (made < wanted) {
                made += yields[Math.floor(random() * yields.length)];
                bought++;
            }
            results.push(bought);
        }
        results.sort((x, y) => x - y);
        // The sampled yields' own mean is a little off; put the orders back on the exact one
        const shift = Math.round(expectedTotal - expectedInputs);
        const at = (p) => Math.max(1, quantile(results, p) + shift);
        return { low: at(0.1), median: at(0.5), high: at(0.9) };
    }
    // Many inputs per order: the inputs to reach N add up to a normal (a renewal count)
    const variance = yields.reduce((sum, v) => sum + (v - mean) ** 2, 0) / yields.length;
    const spread = Math.sqrt((wanted * variance) / mean ** 3);
    return {
        low: Math.max(1, Math.round(expectedTotal - Z_90 * spread)),
        median: Math.round(expectedTotal),
        high: Math.round(expectedTotal + Z_90 * spread),
    };
}

/**
 * One bought input transmuted, with every copy it returns and every retransmuted drop it leads to, until none is left.
 * @returns {number|null} Targets it made, or null past the attempt cap
 */
function simulateInput({ members, order, sourceHrid, targetHrid, random }) {
    const inventory = new Map(order.map((hrid) => [hrid, 0]));
    inventory.set(sourceHrid, 1);
    let made = 0;
    let attempts = 0;
    for (;;) {
        const hrid = order.find((h) => inventory.get(h) > 0);
        if (!hrid) return made;
        if (++attempts > MAX_ATTEMPTS_PER_TRIAL) return null;
        inventory.set(hrid, inventory.get(hrid) - 1);
        const member = members.get(hrid);
        if (random() >= member.successRate) continue;
        let roll = random();
        for (const drop of member.table) {
            const rate = Number(drop?.dropRate || 0);
            if (roll >= rate) {
                roll -= rate;
                continue;
            }
            const min = Number.isFinite(Number(drop.minCount)) ? Number(drop.minCount) : meanCount(drop);
            const max = Number.isFinite(Number(drop.maxCount)) ? Number(drop.maxCount) : min;
            const count = min + Math.floor(random() * (max - min + 1));
            if (drop.itemHrid === targetHrid) made += count;
            else if (inventory.has(drop.itemHrid)) inventory.set(drop.itemHrid, inventory.get(drop.itemHrid) + count);
            break;
        }
    }
}

/**
 * Is a price figure a real number (zero is a real price; null, undefined and NaN are not)?
 * @param {*} value
 * @returns {boolean}
 */
function known(value) {
    return (
        value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0
    );
}

/**
 * Transmuting against buying, per book and in total.
 *
 * Cost per book by transmuting = E * sourcePrice + attemptsPerBook * (coins + catalyst + tea per attempt)
 * minus what the other drops resell for. An input with no price stops the verdict and is named: an
 * unpriced book is unknown, not free (a price of 0 typed in is a price).
 *
 * @param {Object} input
 * @param {Object} input.plan - From {@link transmutePlan}
 * @param {number} input.books - Books to get
 * @param {number|null} input.sourcePrice - Buy price of one source item
 * @param {number|null} input.targetPrice - Buy price of one target book
 * @param {Object<string, number|null>} input.sidePrices - Per other drop, its sell price AFTER tax; absent or null is unpriced
 * @param {number} [input.perAttemptCost=0] - Coins, catalyst and tea per attempt on one source item (a plan from
 *   {@link chainPlan} carries its own `runningCostPerBook`, which wins)
 * @param {number|null} [input.timeCostPerBook] - What the attempts' time is worth per book at the player's gold rate;
 *   null or 0 leaves time out, and the result then has no time-counted figure
 * @param {Object<string, 'sell'|'keep'>} [input.sideModes] - Per other drop: Sold (credited at its sell price) or
 *   Kept (counted, credited nothing, no price needed). Default Sold
 * @returns {{status: 'missing', missing: string[]}|{status: 'ok', costPerBook: number, targetPrice: number,
 *   savingPerBook: number, savingTotal: number, transmuteBetter: boolean, breakevenSourcePrice: number,
 *   neverWorthIt: boolean, sideValuePerBook: number, runningCostPerBook: number, sourceCostPerBook: number}}
 *   `missing` holds `'source'`, `'target'` or the other drop's hrid
 */
export function transmuteVerdict({
    plan,
    books,
    sourcePrice,
    targetPrice,
    sidePrices = {},
    perAttemptCost = 0,
    sideModes = {},
    timeCostPerBook = null,
}) {
    const kept = (hrid) => sideModes?.[hrid] === 'keep';
    const missing = [];
    if (!known(sourcePrice)) missing.push('source');
    if (!known(targetPrice)) missing.push('target');
    for (const side of plan?.sides || []) {
        if (!kept(side.itemHrid) && !known(sidePrices?.[side.itemHrid])) missing.push(side.itemHrid);
    }
    if (!plan || missing.length) return { status: 'missing', missing };

    const sourceCostPerBook = plan.sourceItemsPerBook * Number(sourcePrice);
    const runningCostPerBook = plan.runningCostPerBook ?? plan.attemptsPerBook * perAttemptCost;
    const sideValuePerBook = plan.sides.reduce(
        (sum, side) => sum + (kept(side.itemHrid) ? 0 : side.perBook * Number(sidePrices[side.itemHrid])),
        0
    );
    const time = known(timeCostPerBook) ? Number(timeCostPerBook) : 0;
    const figures = (extra) => {
        const costPerBook = sourceCostPerBook + runningCostPerBook + extra - sideValuePerBook;
        const savingPerBook = Number(targetPrice) - costPerBook;
        // Break-even: the source price at which the two ways cost the same
        const breakeven =
            (Number(targetPrice) + sideValuePerBook - runningCostPerBook - extra) / plan.sourceItemsPerBook;
        return {
            costPerBook,
            savingPerBook,
            savingTotal: savingPerBook * books,
            transmuteBetter: savingPerBook > 0,
            breakevenSourcePrice: Math.max(0, breakeven),
            neverWorthIt: breakeven <= 0,
        };
    };

    return {
        status: 'ok',
        // The headline figures count the time when it was given; `coinsOnly` never does
        ...figures(time),
        coinsOnly: figures(0),
        timeCounted: time > 0,
        timeCostPerBook: time,
        targetPrice: Number(targetPrice),
        sideValuePerBook,
        runningCostPerBook,
        sourceCostPerBook,
    };
}

/**
 * Transmuting against buying for an order of `books`: the whole inputs it takes (`count`, the "Need about" figure
 * rounded up to whole actions), less what the spare outputs are worth. Buying `count` inputs runs them all, so the
 * running cost, the time and the other drops scale up from the mean by `count / mean`, and the targets made beyond
 * the order are spares, credited at `spareTargetValue` each (the caller's choice for them: a sell price after tax
 * once, 0 when kept; null when it is unpriced, which marks the result partial and credits nothing). The per-book
 * fields are the order's total over `books`.
 *
 * @param {Object} input - As {@link transmuteVerdict}, plus:
 * @param {number} input.count - Whole source items the order takes
 * @param {number|null} [input.spareTargetValue=0] - What one spare target is worth
 * @returns {Object} As {@link transmuteVerdict}, with `costTotal`, `count`, `scale` (count over the mean),
 *   `spareTargets` (expected spares), `partial` (a spare had no price) and `perUnit` (the per-book figures)
 */
export function transmuteOrderVerdict({ count, spareTargetValue = 0, ...input }) {
    const unit = transmuteVerdict({ ...input, books: 1 });
    if (unit.status !== 'ok') return unit;
    const books = Number(input.books) || 0;
    const mean = input.plan.sourceItemsPerBook * books;
    const scale = mean > 0 && count > 0 ? count / mean : 1;
    const spareTargets = Math.max(0, books * scale - books);
    const spareKnown = spareTargetValue !== null && spareTargetValue !== undefined && Number.isFinite(spareTargetValue);
    const spareCredit = spareKnown ? spareTargets * spareTargetValue : 0;
    const sourcePrice = Number(input.sourcePrice);
    const order = (v) => {
        // Everything but the inputs themselves (running cost, time, less the other drops), for the mean
        const restPerBook = v.costPerBook - unit.sourceCostPerBook;
        const rest = restPerBook * books * scale - spareCredit;
        const costTotal = count * sourcePrice + rest;
        const savingTotal = unit.targetPrice * books - costTotal;
        const breakeven = count > 0 ? (unit.targetPrice * books - rest) / count : 0;
        return {
            costTotal,
            costPerBook: books > 0 ? costTotal / books : v.costPerBook,
            savingTotal,
            savingPerBook: books > 0 ? savingTotal / books : v.savingPerBook,
            transmuteBetter: savingTotal > 0,
            breakevenSourcePrice: Math.max(0, breakeven),
            neverWorthIt: breakeven <= 0,
        };
    };
    return {
        ...unit,
        ...order(unit),
        coinsOnly: order(unit.coinsOnly),
        perUnit: { costPerBook: unit.costPerBook, savingPerBook: unit.savingPerBook },
        sideValuePerBook: unit.sideValuePerBook * scale,
        count,
        scale,
        spareTargets,
        partial: spareTargets > 1e-9 && !spareKnown,
    };
}
