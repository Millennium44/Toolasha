/**
 * The net worth forecast on an after-tax series.
 *
 * Each snapshot stores `tax`: the market tax its `total` would owe if everything the market trades were sold.
 * Coins and untradable items owe none, and a sell listing is already valued net of its fee. The forecast projects
 * `total - tax`, so a target and a p50 read as what the player could actually keep.
 *
 * Snapshots recorded before `tax` existed carry none. They are rebased rather than mixed in: each is scaled by the
 * tax share of the oldest snapshot that has one. A constant share leaves their percentage changes exactly what
 * they were, and the seam to the first stamped snapshot is continuous, so no artificial step lands in the history.
 */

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
 * The series with each total taken after tax.
 * @param {Array<Object>} original - The stored points (carry `tax`)
 * @param {Array<Object>} shifted - The same points with setting-change steps taken out and rebased, same `t`s
 * @param {number|null} [liveShare] - The tax share of the live reading, used when no stored point has a stamp
 * @returns {{points: Array<Object>, basis: 'after-tax'|'gross', legacyScaled: boolean}} `gross` when no tax share
 *   is known yet, so nothing is invented
 */
export function afterTaxSeries(original, shifted, liveShare = null) {
    const stamped = (original || []).find((point) => taxShare(point) !== null);
    const seed = stamped ? taxShare(stamped) : Number.isFinite(liveShare) ? liveShare : null;
    if (seed === null) return { points: shifted, basis: 'gross', legacyScaled: false };

    const byTime = new Map((original || []).map((point) => [point.t, point]));
    let legacyScaled = false;
    const points = shifted.map((point) => {
        const share = taxShare(byTime.get(point.t) ?? point);
        if (share === null) legacyScaled = true;
        return { ...point, total: point.total * (1 - (share ?? seed)) };
    });
    return { points, basis: 'after-tax', legacyScaled };
}
