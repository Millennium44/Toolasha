/**
 * Skilling success in Labyrinth rooms and guild skilling trials.
 *
 * The game's own help text on the test server (patch of 2026-12-04):
 * `SkillingSuccessRate = MAX(5%, 0.70 * (1 + LevelBonus + ChallengeSuccess + Buffs))`.
 * The base factor was 0.80 before it, and live still runs that. Challenge Success is a new
 * equipment (and talisman) noncombat stat that raises the rate in those rooms and trials only.
 * Staged behind the patch gate (patch-gate.js); when the patch reaches live, delete the gate and the old branch.
 */

import { patchRulesActive } from './patch-gate.js';

/** Challenge Success noncombat stat for every skill */
export const GENERIC_CHALLENGE_SUCCESS_FIELD = 'skillingChallengeSuccess';

/**
 * The base factor of the skilling success formula on this server.
 * Read at the point of use so a test can drive both servers.
 * @returns {number} 0.7 on the test server, 0.8 on live
 */
export function skillingChallengeBaseRate() {
    return patchRulesActive() ? 0.7 : 0.8;
}

/**
 * The per-skill Challenge Success stat name.
 * @param {string} skillId - e.g. 'cheesesmithing'
 * @returns {string} e.g. 'cheesesmithingChallengeSuccess'
 */
export function challengeSuccessField(skillId) {
    return `${skillId}ChallengeSuccess`;
}

/**
 * Challenge Success out of a summed noncombat-stat object (a loadout's totals, a talisman's lines).
 * Zero on live, where the stat does not exist and nothing should move.
 * @param {Object|null|undefined} totals - `{statName: fraction}`
 * @param {string} skillId - e.g. 'cheesesmithing'
 * @returns {number} Fraction (0.02 is 2%)
 */
export function challengeSuccessFromTotals(totals, skillId) {
    if (!patchRulesActive() || !totals) return 0;
    return (
        (Number(totals[challengeSuccessField(skillId)]) || 0) + (Number(totals[GENERIC_CHALLENGE_SUCCESS_FIELD]) || 0)
    );
}
