/**
 * Per-player figures of a finished run that are read off raw counters the engine keeps. The counters sum across the
 * worker chunks of a split run, so a share is only ever worked out here, never merged.
 */

/** Hover for the effective DPS row */
export const EFFECTIVE_DPS_HOVER =
    'Damage by who caused it: each hit is shared between the player who dealt it and the teammates whose effects ' +
    'raised it, each credited with what the hit would lose without their effect. When two cast the same buff, the ' +
    'stronger one counts only for what it adds over the other. The players add up to the party DPS. ' +
    'Counted: Amplify, crit, attack speed (autos) and cast speed (spells with no cooldown) auras; damage taken, ' +
    'armor, resistance and evasion debuffs, Provoke included. Not counted: healing, mana, threat and defensive ' +
    'effects, or cooldowns. A killing blow is shared the same way, even when a weaker hit would have killed too.';

/** Hover for the two low-health rows */
export const LOW_HEALTH_HOVER =
    'Share of the time this player was alive with monsters up. Time under 25% is part of the time under 50%; time ' +
    'spent dead and the wait between waves are not counted.';

/** Hover for the dead-time row */
export const DEAD_TIME_HOVER = 'Share of the whole run this player was down, waits between waves included.';

/**
 * A player's DPS by who caused the damage, not who dealt it.
 * @param {Object} simResult - A run's result
 * @param {string} hrid - The player
 * @returns {{effective: number, own: number, given: number, received: number}|null} All per second: `own` as dealt,
 *   `given` the part of it credited to teammates, `received` what they dealt thanks to this player. Null for one
 *   player alone, on a result without the counters and for a player who was not in the run
 */
export function effectiveDps(simResult, hrid) {
    const dealt = simResult?.totalDamageDealt;
    const helped = simResult?.damageHelped;
    if (!dealt || !helped || !(simResult.simulatedTime > 0)) return null;
    let given = 0;
    let received = 0;
    for (const dealer in helped) {
        for (const helper in helped[dealer]) {
            if (dealer === hrid) given += helped[dealer][helper];
            else if (helper === hrid) received += helped[dealer][helper];
        }
    }
    // Nobody's damage and nobody's time: not a 0 but no such player. One who dealt nothing still has their time
    if (dealt[hrid] === undefined && received === 0 && !simResult.lowHealthTime?.[hrid]) return null;
    const seconds = simResult.simulatedTime / 1e9;
    const own = dealt[hrid] || 0;
    return {
        effective: (own - given + received) / seconds,
        own: own / seconds,
        given: given / seconds,
        received: received / seconds,
    };
}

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
