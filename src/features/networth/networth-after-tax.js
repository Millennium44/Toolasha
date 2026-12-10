/**
 * The net worth forecast on an after-tax series.
 *
 * Each snapshot stores `tax`: the market tax its `total` would owe if everything the market trades were sold.
 * Coins and untradable items owe none, and a sell listing is already valued net of its fee. The forecast projects
 * `total - tax`, so a target and a p50 read as what the player could actually keep.
 *
 * Snapshots recorded before `tax` existed carry none. They are rebased rather than mixed in: each is scaled by the
 * tax share of the stamped snapshots around them (interpolated by time; the first or last stamp's share outside
 * them), so no step lands at the edge of a block of them, and a share that does not move leaves percentage changes as
 * they were.
 */

import { countedShares } from './networth-markers.js';

/**
 * A snapshot's tax as a share of its total.
 * @param {Object} point - A snapshot
 * @returns {number|null} 0..1, or null when the snapshot has no tax stamp
 */
function taxShare(point) {
    if (!Number.isFinite(point?.tax) || !(point.total > 0)) return null;
    return Math.min(1, Math.max(0, point.tax / point.total));
}

/**
 * The tax each counted setting change moved on its own: a switch that leaves the gross total alone but changes what
 * would be owed (ability books valued as stock instead of a cost). Stored by the marker as `taxStep` on the change.
 * @param {Array<Object>} original - The stored points
 * @returns {Map<number, number>} Point `t` to the tax step its counted marker carries
 */
function taxSteps(original) {
    const counted = countedShares(original);
    const steps = new Map();
    for (const point of original) {
        // Only the changes this marker counts as new: a repeat of another device's marking adds nothing
        const fresh = point?.marker ? counted.get(point.t)?.fresh : null;
        if (!fresh) continue;
        let sum = 0;
        for (const change of fresh) if (Number.isFinite(change.taxStep)) sum += change.taxStep;
        if (sum !== 0) steps.set(point.t, sum);
    }
    return steps;
}

/**
 * The series with each total taken after tax.
 * @param {Array<Object>} original - The stored points (carry `tax`)
 * @param {Array<Object>} shifted - The same points with setting-change steps taken out and rebased, same `t`s
 * @param {number|null} [liveShare] - The tax share of the live reading, used when no stored point has a stamp
 * @param {boolean} [ironCow] - An Iron Cow owes no tax whatever its books setting, so nothing is adjusted
 * @returns {{points: Array<Object>, basis: 'after-tax'|'gross', legacyScaled: boolean}} `gross` when no tax share
 *   is known yet, so nothing is invented
 */
export function afterTaxSeries(original, shifted, liveShare = null, ironCow = false) {
    const source = original || [];
    const steps = ironCow ? new Map() : taxSteps(source);
    let movedTotal = 0;
    for (const step of steps.values()) movedTotal += step;
    // A stamped point's share with the tax moved by a setting change taken out, so the switch is no step
    const shares = new Map();
    let moved = 0;
    for (const point of [...source].sort((a, b) => a.t - b.t)) {
        moved += steps.get(point.t) ?? 0;
        const share = taxShare(point);
        if (share !== null && Number.isFinite(point.t)) {
            // Anchored to the latest setting, so the last point keeps its real tax and only earlier ones move
            shares.set(point.t, Math.min(1, Math.max(0, share - (moved - movedTotal) / point.total)));
        }
    }
    const stamps = [...shares.entries()].sort((a, b) => a[0] - b[0]);
    if (stamps.length === 0 && !Number.isFinite(liveShare)) {
        return { points: shifted, basis: 'gross', legacyScaled: false };
    }

    // An unstamped point (another device on an older build) sits on the line between the stamped points around it,
    // so no edge of a block of them is a step; before the first stamp it takes the first's share, after the last
    // the last's
    const shareAt = (t) => {
        if (stamps.length === 0) return liveShare;
        if (t <= stamps[0][0]) return stamps[0][1];
        for (let i = 1; i < stamps.length; i += 1) {
            const [t1, s1] = stamps[i];
            if (t > t1) continue;
            const [t0, s0] = stamps[i - 1];
            return s0 + ((s1 - s0) * (t - t0)) / (t1 - t0);
        }
        return stamps.at(-1)[1];
    };

    // A stamped point owes the tax it recorded, whatever the rebased gross did: a setting step moves gross only. Every
    // include switch covers untradable rows (tokens, credits, cowbells, which owe none), and an exclusion toggle
    // moves neither the total nor the tax (the total counts excluded items, and they are taxed), so only the books
    // switch moves tax, and that is taken out above. Multiplying the rebased gross by the share would put a step
    // back into growth.
    const totals = new Map(source.map((point) => [point.t, point.total]));
    let legacyScaled = false;
    const points = shifted.map((point) => {
        const own = shares.get(point.t);
        if (own === undefined) {
            legacyScaled = true;
            return { ...point, total: point.total * (1 - shareAt(point.t)) };
        }
        return { ...point, total: point.total - own * (totals.get(point.t) ?? point.total) };
    });
    return { points, basis: 'after-tax', legacyScaled };
}
