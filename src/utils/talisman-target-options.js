/**
 * Targets worth comparing for one talisman, from its last line ranking: "any 3 of 8 at G3", "any 3 of 8 at G3, one at
 * G6" and so on, each with the gain it would bring. What each costs is the reroll advisor's to work out (it owns the
 * solver); {@link worthShowing} then drops every target another one beats on both.
 *
 * Gain is measured as "Improve mine" does: the target's lines at the grades asked for, less what the talisman's lines
 * are worth now at theirs. A pool has no single gain, so it is the average over the sets a reroll can end on, each set
 * as likely as its lines' draw weights make it. Grades above the ones asked for, and lines outside the pool, are not
 * counted. `least` is the poorest set.
 */

import { ANY_K_MAX_POOL, planAnyKTarget, valueAtGrade } from './talisman-line-sets.js';
import { normalizeTarget } from './talisman-reroll-solver.js';

/** A line worth at least this share of the best one is good enough for the wide pools */
const GOOD_SHARE = 0.5;
/** Fewest lines a target asks for, counted down from what the talisman holds */
const FEWER_LINES = 2;
/** Most rows a list shows */
export const MAX_ROWS = 6;

/** Every way of picking `size` of `items` */
function subsets(items, size, from = 0) {
    if (size <= 0) return [[]];
    const out = [];
    for (let i = from; i <= items.length - size; i++) {
        for (const rest of subsets(items, size - 1, i + 1)) out.push([items[i], ...rest]);
    }
    return out;
}

/**
 * What a target's lines are worth once it is met.
 * @param {{targets: Array<Object>, need: number, high?: Object|null}} target
 * @param {function(string, number): number} valueOf - (hrid, grade)
 * @param {function(string): number} weightOf - Draw weight
 * @returns {{average: number, least: number}}
 */
export function targetValue({ targets, need, high: asked = null }, valueOf, weightOf) {
    const { pool, need: k, requiredCount, high } = normalizeTarget(targets, need, asked);
    const required = pool.filter((t) => t.required === true);
    const optional = pool.filter((t) => t.required !== true);
    let sum = 0;
    let mass = 0;
    let least = Infinity;
    for (const picked of subsets(optional, k - requiredCount)) {
        const lines = [...required, ...picked];
        const base = lines.reduce((total, t) => total + valueOf(t.hrid, t.minGrade), 0);
        // Which of them is the high one is as likely as any other
        const lifts = high
            ? lines.map((t) => valueOf(t.hrid, Math.max(t.minGrade, high.grade)) - valueOf(t.hrid, t.minGrade))
            : [];
        const lifted = high ? (high.count * lifts.reduce((a, b) => a + b, 0)) / lifts.length : 0;
        const poorest = high
            ? [...lifts]
                  .sort((a, b) => a - b)
                  .slice(0, high.count)
                  .reduce((a, b) => a + b, 0)
            : 0;
        const p = picked.reduce((product, t) => product * (weightOf(t.hrid) || 0), 1);
        sum += p * (base + lifted);
        mass += p;
        least = Math.min(least, base + poorest);
    }
    return { average: mass > 0 ? sum / mass : 0, least: Number.isFinite(least) ? least : 0 };
}

/** The lines at least half as good as the best one, one Special among them, as a pool with nothing required */
function widePool(rows, grade, maxPool) {
    const scored = rows
        .filter((row) => !row.noEffect && valueAtGrade(row, grade) > 0)
        .sort((a, b) => valueAtGrade(b, grade) - valueAtGrade(a, grade) || a.hrid.localeCompare(b.hrid));
    const best = scored.length ? valueAtGrade(scored[0], grade) : 0;
    let special = false;
    return scored
        .filter((row) => {
            if (valueAtGrade(row, grade) < best * GOOD_SHARE) return false;
            if (!row.special) return true;
            const first = !special;
            special = true;
            return first;
        })
        .slice(0, maxPool)
        .map((row) => ({ hrid: row.hrid, minGrade: grade }));
}

/** A target in words, e.g. "Any 3 of 8 at G3, one at G6" */
export function targetLabel({ targets, need, high }) {
    const grade = `at G${targets[0]?.minGrade}`;
    const sure = targets.filter((t) => t.required).length;
    const all = need >= targets.length;
    const lines = all
        ? need === 1
            ? 'This one line'
            : `All ${need} lines`
        : `Any ${need} of ${targets.length}${sure ? ` (${sure} required)` : ''}`;
    return `${lines} ${grade}${high ? `, ${high.count === 1 ? 'one' : high.count} at G${high.grade}` : ''}`;
}

/**
 * The targets to compare, with their gains, before any is costed.
 * @param {Object} record - A ranking record (utils/talisman-ranking-record.js)
 * @param {Object} params
 * @param {Array<{hrid: string, grade: number}>} params.modifiers - The talisman's lines now
 * @param {number} params.maxGrade
 * @param {Object} params.modifierDetailMap
 * @param {Array<string>} params.optionHrids - Lines that can roll on this talisman type
 * @param {function(Array<Object>, Object|null): boolean} [params.fits] - Whether the solver takes a pool
 * @returns {{options: Array<{targets: Array<Object>, need: number, high: Object|null, label: string, gain: number,
 *   least: number, gainPct: number|null, leastPct: number|null}>, unranked: number, unreal: number, ungraded: boolean}} Only targets
 *   with a gain. `unranked`: lines the talisman holds that the ranking does not list, counted as nothing. `unreal`: held
 *   lines whose gain rests on an unpriced input, counted as nothing too. `ungraded`:
 *   the ranking does not say what its lines are worth at each grade, so nothing can be compared
 */
export function targetOptions(record, { modifiers, maxGrade, modifierDetailMap, optionHrids, fits = () => true }) {
    const offered = new Set(optionHrids);
    const ranked = (record?.rows || []).filter((row) => offered.has(row.hrid));
    // Without a figure per grade a line would count the same at G6 as at G3
    const rows = ranked.filter((row) => Array.isArray(row.byGrade) && row.byGrade.length >= maxGrade);
    const byHrid = new Map(rows.map((row) => [row.hrid, row]));
    const lines = modifiers || [];
    const current = lines.reduce((sum, m) => sum + valueAtGrade(byHrid.get(m.hrid), m.grade), 0);
    const unranked = lines.filter((m) => !byHrid.has(m.hrid)).length;
    const unreal = lines.filter((m) => byHrid.get(m.hrid)?.gainUnreal).length;
    if (rows.length === 0) return { options: [], unranked, unreal, ungraded: ranked.length > 0 };
    // One percentage scale for every line: its value and its percentage are the same reading
    const scale = rows
        .filter((row) => Number.isFinite(row.valuePct) && row.value !== 0)
        .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))[0];
    const percent = (value) => (scale ? value * (scale.valuePct / scale.value) : null);
    const valueOf = (hrid, grade) => valueAtGrade(byHrid.get(hrid), grade);
    const weightOf = (hrid) => Number(modifierDetailMap?.[hrid]?.weight) || 0;

    const base = Math.min(maxGrade, Math.max(1, Math.floor(record.grade) || 1));
    const most = Math.min(lines.length, rows.length);
    const seen = new Set();
    const at = (grade, high) => {
        const found = [];
        for (let k = most; k >= Math.max(1, most - FEWER_LINES); k--) {
            const plan = planAnyKTarget(rows, {
                grade,
                k,
                maxPool: ANY_K_MAX_POOL,
                fits: (pool) => fits(pool, high),
            });
            const wide = widePool(rows, grade, ANY_K_MAX_POOL);
            const pools = [plan?.need === k ? plan.targets : [], wide.length >= k ? wide : []];
            for (const targets of pools) {
                if (targets.length === 0 || !fits(targets, high)) continue;
                const rule = normalizeTarget(targets, k, high).high;
                // Asked for but adding nothing: the target without it is listed already
                if (high && !rule) continue;
                const key = JSON.stringify([targets.map((t) => [t.hrid, !!t.required]).sort(), k, grade, rule]);
                if (seen.has(key)) continue;
                seen.add(key);
                const value = targetValue({ targets, need: k, high: rule }, valueOf, weightOf);
                const gain = value.average - current;
                if (!(gain > 0)) continue;
                const least = value.least - current;
                found.push({
                    targets,
                    need: k,
                    high: rule,
                    label: targetLabel({ targets, need: k, high: rule }),
                    gain,
                    least,
                    gainPct: percent(gain),
                    leastPct: percent(least),
                });
            }
        }
        return found;
    };

    // The ranking's own grade and the next one, moving up past grades the talisman already beats
    const options = [];
    for (let grade = base, used = 0; grade <= maxGrade && used < 2; grade++) {
        const found = at(grade, null);
        if (found.length > 0) used++;
        options.push(...found);
    }
    if (base < maxGrade) options.push(...at(base, { count: 1, grade: maxGrade }));
    return { options, unranked, unreal, ungraded: false };
}

/**
 * The rows a list shows, cheapest first: a target another one beats (as much gain for no more) is left out, and past
 * {@link MAX_ROWS} the ones closest in gain to the row before go first.
 * @param {Array<{gain: number, value: number}>} costed - Options with their cost on the solver's scale
 * @param {number} [max]
 * @returns {Array<Object>}
 */
export function worthShowing(costed, max = MAX_ROWS) {
    const kept = [];
    for (const option of [...costed].sort((a, b) => a.value - b.value || b.gain - a.gain)) {
        if (kept.length === 0 || option.gain > kept[kept.length - 1].gain) kept.push(option);
    }
    while (kept.length > max) {
        let drop = 1;
        for (let i = 2; i < kept.length - 1; i++) {
            if (kept[i].gain - kept[i - 1].gain < kept[drop].gain - kept[drop - 1].gain) drop = i;
        }
        kept.splice(drop, 1);
    }
    return kept;
}
