/**
 * Weighted upgrade comparison across two or three Combat Sim zones (#547).
 *
 * Each zone is an ordinary single-zone upgrade analysis (`runUpgradeAnalysis`) of the same player and loadout.
 * This module only combines finished analyses: it never simulates, so changing a weight recomputes without a run.
 *
 * The rules, against the single-zone path's:
 * - A gain is an absolute rate difference against that zone's own baseline (profit: `economics.profitGainPerHour`;
 *   EXP: the xp/hr difference). The weighted gain is Σ wᵢ·gainᵢ over the zones with a positive weight; percentages
 *   are never averaged. The weighted percent is the weighted upgraded rate over the weighted baseline rate, on
 *   `computeDeltas`' scale (a zero baseline reads 100 for any gain).
 * - The purchase is bought once: its cost counts once, however many zones it is measured in. Costs read at
 *   different moments that disagree are flagged and the highest is used; an unknown cost in any zone is unknown.
 * - Each zone's standard error comes from that zone's own paired noise (profit on `profitScale`, as
 *   `significantDeltas` judges it). The zones are fought by one character with one seed, so their errors are not
 *   independent: they are added linearly (Σ wᵢ·σᵢ), never in quadrature, which can only overstate the error. The
 *   weighted gain is significant when it clears `SIGNIFICANCE_Z` times that.
 * - A running cost nothing prices (`costUnpriced`) in any weighted zone makes the profit gain a ceiling: never
 *   significant, never ranked, no repay time — as one zone treats it. When the unpriced cost is the replaced drink
 *   (`costUnpricedBaseline`) the gain is unknown, not a ceiling, and is shown as such rather than as a figure.
 * - A running cost priced from the game's market value (`costEstimated`) in any weighted zone marks that zone's
 *   gain and the weighted gain as estimates ("~"); the figures and the ranking stay, as one zone keeps them.
 * - A verify that refuted the objective in any weighted zone takes the row out of the ranking.
 * - A cheaper or losing drink swap (`isUnrankedSwap`) in any weighted zone is shown but never ranked.
 * - Combat-level rows are not purchases and ability orders have their own section: neither is combined.
 * - A zone with a positive weight that did not finish (stopped, failed, not run) gives no weighted figure at all,
 *   rather than counting as zero gain. A candidate missing from a finished weighted zone is incomplete, not zero.
 * - A significant loss in any zone stays visible (`regressions`), even when the weighted result is positive.
 *
 * @module multi-zone-upgrades
 */

import { candidateKey, SIGNIFICANCE_Z, GOLD_PER_STEP_PCT } from './upgrade-advisor.js';
import { isUnrankedSwap } from './upgrade-fold.js';
import { partialCostOf } from './cost-basis-text.js';
import { profitScale } from './trigger-tuning.js';

/** At most this many zones in one comparison. */
export const MAX_ZONE_SCENARIOS = 3;

/** Costs read in two zone runs that differ by more than this share are flagged. */
const COST_DIFFER_SHARE = 0.005;

/** Rows never combined: not purchases, or measured in their own section. */
const NOT_COMBINED = new Set(['combat_level', 'ability_order']);

/** The objectives a weighted comparison can rank on: rate objectives only (#547 defers a combined Score). */
export const ZONE_OBJECTIVES = {
    profit: { label: 'Profit/hr', verifyKey: 'profit' },
    xp: { label: 'EXP/hr', verifyKey: 'xp' },
};

/** Scenario states that finished: a zone with nothing to compare finished too. */
const FINISHED = new Set(['done', 'empty']);

/**
 * Normalize play-time weights to fractions that sum to 1. A negative, missing or non-numeric weight counts as 0.
 * @param {Array<number|string>} weights
 * @returns {number[]|null} Null when no weight is positive: the allocation is refused, not guessed
 */
export function normalizeZoneWeights(weights) {
    const clean = (weights || []).map((w) => {
        const n = Number(w);
        return Number.isFinite(n) && n > 0 ? n : 0;
    });
    const sum = clean.reduce((a, b) => a + b, 0);
    if (!(sum > 0)) return null;
    return clean.map((w) => w / sum);
}

/**
 * Whole percentages for display that sum to 100 (largest remainder).
 * @param {number[]} fractions - From {@link normalizeZoneWeights}
 * @returns {number[]}
 */
export function weightPercents(fractions) {
    const raw = fractions.map((f) => f * 100);
    const floors = raw.map(Math.floor);
    let left = 100 - floors.reduce((a, b) => a + b, 0);
    const order = raw.map((r, i) => [r - floors[i], i]).sort((a, b) => b[0] - a[0]);
    for (const [, i] of order) {
        if (left <= 0) break;
        if (fractions[i] > 0) {
            floors[i] += 1;
            left -= 1;
        }
    }
    return floors;
}

/**
 * A zone's baseline rate on the objective.
 * @param {Object} baseline - `results.baseline` metrics
 * @param {string} objective
 * @returns {number}
 */
function baselineRate(baseline, objective) {
    return objective === 'xp' ? baseline?.xpPerHour || 0 : baseline?.profitPerHour || 0;
}

/**
 * One zone's measurement of one row on the objective: the absolute gain per hour and its standard error.
 * @param {Object} row - Result row
 * @param {Object} baseline - That zone's baseline metrics
 * @param {string} objective
 * @returns {{gain: number, sigma: number, significant: boolean, pct: number}}
 */
export function zoneGain(row, baseline, objective) {
    const base = baselineRate(baseline, objective);
    let gain;
    let sigma;
    if (objective === 'xp') {
        gain = (row.metrics?.xpPerHour || 0) - base;
        const pct = row.noise?.xp;
        // computeDeltas takes xp as a share of |baseline|, so its error is too
        sigma = Number.isFinite(pct) ? (pct / 100) * Math.abs(base) : 0;
    } else {
        gain = Number.isFinite(row.economics?.profitGainPerHour)
            ? row.economics.profitGainPerHour
            : (row.metrics?.profitPerHour || 0) - base;
        const pct = row.noise?.profit;
        const scale = profitScale({
            profit: baseline?.profitPerHour,
            revenue: baseline?.revenuePerHour,
            cost: baseline?.costPerHour,
        });
        // As significantDeltas: an error it cannot read is no error bar at all (the row is judged on its gain)
        sigma = Number.isFinite(pct) ? (pct / 100) * scale : 0;
    }
    const significant = row.significantBy ? row.significantBy[objective] === true : Math.abs(gain) > 0;
    return { gain, sigma, significant, pct: pctDelta(base, base + gain) };
}

/**
 * `computeDeltas`' percentage: a share of |baseline|, and 100 for any gain over a zero baseline.
 * @param {number} base
 * @param {number} upgraded
 * @returns {number}
 */
function pctDelta(base, upgraded) {
    if (base === 0) return upgraded > 0 ? 100 : 0;
    return ((upgraded - base) / Math.abs(base)) * 100;
}

/**
 * Gold per 0.01% on the weighted percent, as `computeGoldPerImprovement` quotes one zone's: Infinity for no gain
 * or an unknown cost, and at or below free the net gold itself, so every free or paying swap sits above every
 * purchase in size order.
 * @param {number|null} cost
 * @param {number} pct
 * @returns {number}
 */
function goldPerStep(cost, pct) {
    const safeCost = cost == null ? Infinity : cost;
    if (!(pct > 0)) return Infinity;
    if (safeCost <= 0) return safeCost;
    return safeCost / (pct / GOLD_PER_STEP_PCT);
}

/**
 * The cost the purchase is counted at once, from every zone it was measured in.
 * @param {Array<number|null|undefined>} costs
 * @returns {{cost: number|null, differs: boolean}}
 */
function onceCost(costs) {
    if (!costs.length || costs.some((c) => c == null || !Number.isFinite(c))) return { cost: null, differs: false };
    const max = Math.max(...costs);
    const min = Math.min(...costs);
    const differs = max - min > COST_DIFFER_SHARE * Math.max(Math.abs(max), Math.abs(min), 1);
    return { cost: max, differs };
}

/**
 * Combine finished zone analyses into one weighted comparison.
 *
 * @param {Array<{key: string, label: string, weight: number, state: string, results: Object|null}>} scenarios -
 *   In display order. `state` is the run's ending for that zone (`done`, `empty`, `stopped`, `failed`, `notrun`)
 * @param {string} [objective='profit'] - A {@link ZONE_OBJECTIVES} key
 * @returns {{objective: string, weights: number[]|null, percents: number[]|null, complete: boolean,
 *   unfinished: string[], baseline: number|null, rows: Array<Object>}} `complete` is false when a zone with a
 *   positive weight did not finish (no row then carries a weighted figure); `weights` is null for an all-zero
 *   allocation
 */
export function combineZoneUpgrades(scenarios, objective = 'profit') {
    const obj = ZONE_OBJECTIVES[objective] ? objective : 'profit';
    const weights = normalizeZoneWeights(scenarios.map((s) => s.weight));
    const percents = weights ? weightPercents(weights) : null;
    const weighted = (i) => Boolean(weights && weights[i] > 0);
    const unfinished = scenarios.filter((s, i) => weighted(i) && !FINISHED.has(s.state)).map((s) => s.label);
    const complete = Boolean(weights) && unfinished.length === 0;

    // Every candidate any zone measured, in the first zone's order, then the others'
    const byKey = new Map();
    scenarios.forEach((scenario, zi) => {
        for (const row of scenario.results?.results || []) {
            if (NOT_COMBINED.has(row?.candidate?.type)) continue;
            const key = candidateKey(row);
            if (!byKey.has(key))
                byKey.set(key, { key, candidate: row.candidate, perZone: new Array(scenarios.length) });
            const entry = byKey.get(key);
            // Two rows under one key in one zone (should not happen): the first is kept, as the table keys its rows
            if (!entry.perZone[zi]) entry.perZone[zi] = row;
        }
    });

    let weightedBaseline = null;
    if (complete) {
        weightedBaseline = scenarios.reduce(
            (sum, s, i) => sum + (weighted(i) ? weights[i] * baselineRate(s.results?.baseline, obj) : 0),
            0
        );
    }

    const rows = [];
    for (const entry of byKey.values()) {
        const zones = scenarios.map((scenario, zi) => {
            const row = entry.perZone[zi];
            if (!row || !scenario.results?.baseline) return { present: false };
            const measured = zoneGain(row, scenario.results.baseline, obj);
            return {
                present: true,
                ...measured,
                regression: measured.significant && measured.gain < 0,
                unpriced: obj === 'profit' && Boolean(row.costUnpriced?.length),
                // The replaced drink has no price: the zone's own table reads "Unknown" for this gain
                unknown: obj === 'profit' && Boolean(row.costUnpricedBaseline?.length),
                // Running costs priced from the game's market value: counted, but an estimate
                estimated: obj === 'profit' && !row.costUnpriced?.length ? row.costEstimated || [] : [],
                refuted: Boolean(row.verifyRefuted?.includes(ZONE_OBJECTIVES[obj].verifyKey)),
                unrankedSwap: isUnrankedSwap(row),
                // This zone's gain is from a quick run: the row was ruled out early there
                stoppedEarly: row.stoppedEarly || null,
                cost: row.cost,
            };
        });
        const missing = scenarios
            .filter((s, i) => weighted(i) && FINISHED.has(s.state) && !zones[i].present)
            .map((s) => s.label);
        const measuredZones = zones.filter((z) => z.present);
        const { cost, differs } = onceCost(measuredZones.map((z) => z.cost));
        const regressions = scenarios.filter((s, i) => zones[i].regression).map((s) => s.label);
        // A price with part of it left out (a floor) or guessed in any zone qualifies the one cost counted: a floor
        // wins, since a figure known to be low is the stronger warning
        const partials = entry.perZone.map((r) => partialCostOf(r)).filter(Boolean);
        const partial = partials.find((p) => p.kind === 'floor') || partials[0] || null;
        const out = {
            key: entry.key,
            candidate: entry.candidate,
            description: entry.candidate?.description || '',
            cost,
            costDiffers: differs,
            ...(partial ? { partialCost: partial.reason, partialCostKind: partial.kind } : {}),
            zones,
            regressions,
            missing,
            weighted: null,
            status: 'incomplete',
        };
        if (complete && !missing.length) {
            const inWeight = zones.filter((z, i) => weighted(i));
            const gain = zones.reduce((sum, z, i) => sum + (weighted(i) ? weights[i] * z.gain : 0), 0);
            const sigma = zones.reduce((sum, z, i) => sum + (weighted(i) ? weights[i] * z.sigma : 0), 0);
            const pct = pctDelta(weightedBaseline, weightedBaseline + gain);
            const unpriced = inWeight.some((z) => z.unpriced);
            const unknown = inWeight.some((z) => z.unknown);
            const estimated = [...new Set(inWeight.flatMap((z) => z.estimated || []))];
            const refuted = inWeight.some((z) => z.refuted);
            const unrankedSwap = inWeight.some((z) => z.unrankedSwap);
            const significant = !unpriced && Math.abs(gain) > SIGNIFICANCE_Z * sigma;
            // As the zone's own table (`freeSwapEconomics`): a free talisman swap repays only through a real gain
            const idleFreeSwap = entry.candidate?.type === 'talisman_swap' && !(significant && gain > 0);
            let repayHours = null;
            if (obj === 'profit' && !unpriced && cost != null) {
                // A free row that loses profit never repays either (`computeEconomics`)
                if (idleFreeSwap || !(gain > 0)) repayHours = Infinity;
                else repayHours = cost <= 0 ? 0 : cost / gain;
            }
            out.weighted = {
                gain,
                sigma,
                pct,
                significant,
                unpriced,
                unknown,
                estimated,
                refuted,
                unrankedSwap,
                goldPer: significant && !refuted ? goldPerStep(cost, pct) : Infinity,
                repayHours,
            };
            if (unpriced) out.status = 'unpriced';
            else if (refuted) out.status = 'refuted';
            else if (unrankedSwap) out.status = 'swap';
            else if (!significant) out.status = 'noise';
            else if (gain <= 0) out.status = 'worse';
            else if (cost == null) out.status = 'unknown-cost';
            else out.status = 'ranked';
        }
        rows.push(out);
    }

    const order = { ranked: 0, 'unknown-cost': 1, noise: 2, swap: 3, unpriced: 4, refuted: 5, worse: 6, incomplete: 7 };
    rows.sort((a, b) => {
        if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
        if (a.status === 'ranked') return a.weighted.goldPer - b.weighted.goldPer;
        const ga = a.weighted?.gain ?? -Infinity;
        const gb = b.weighted?.gain ?? -Infinity;
        return gb - ga;
    });
    let rank = 0;
    for (const row of rows) if (row.status === 'ranked') row.rank = ++rank;

    return { objective: obj, weights, percents, complete, unfinished, baseline: weightedBaseline, rows };
}
