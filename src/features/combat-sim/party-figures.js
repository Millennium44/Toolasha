/**
 * Per-player figures of a finished run that are read off raw counters the engine keeps. The counters sum across the
 * worker chunks of a split run, so a share is only ever worked out here, never merged.
 */

/** Hover for the two low-health rows */
export const LOW_HEALTH_HOVER =
    'Share of the time this player was alive with monsters up. Time under 25% is part of the time under 50%; time ' +
    'spent dead and the wait between waves are not counted.';

/** Hover for the dead-time row */
export const DEAD_TIME_HOVER = 'Share of the whole run this player was down, waits between waves included.';

/**
 * How much of the run a player spent hurt or down.
 * @param {Object} simResult - A run's result
 * @param {string} hrid - The player
 * @returns {{under50: number, under25: number, dead: number}|null} Shares from 0 to 1; null on a result without the
 *   counters. `under50` and `under25` are of the time alive in a fight, `dead` of the whole run
 */
export function lowHealthShares(simResult, hrid) {
    const time = simResult?.lowHealthTime?.[hrid];
    if (!time || !(simResult.simulatedTime > 0)) return null;
    const ofFight = (value) => (time.fight > 0 ? value / time.fight : 0);
    return {
        under50: ofFight(time.under50),
        under25: ofFight(time.under25),
        dead: time.dead / simResult.simulatedTime,
    };
}

/**
 * A share as a percentage that never rounds a real dip down to nothing.
 * @param {number} share - From 0 to 1
 * @returns {string} e.g. "12.3%", "<0.1%", "0%"
 */
export function sharePercent(share) {
    if (!(share > 0)) return '0%';
    return share < 0.0005 ? '<0.1%' : `${(share * 100).toFixed(1)}%`;
}
