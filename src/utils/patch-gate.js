/**
 * What the game data carries of the 2026-12 patches.
 *
 * The patches are on both servers, so main-thread code applies their rules without asking. What is left here is the
 * data marker a sim payload's `dragonPlanetRules` is filled from, for a payload built from older data.
 */

const PATCH_MARKER_ACTION = '/actions/combat/constellation_temple';

/**
 * Whether the game data is the post-patch data.
 * @param {Object|null|undefined} clientData - initClientData
 * @returns {boolean} True when the Constellation Temple action is present
 */
export function hasPatchGameData(clientData) {
    return Boolean(clientData?.actionDetailMap?.[PATCH_MARKER_ACTION]);
}
