/**
 * What the game data carries of the 2026-12 patches.
 *
 * The patch is on both servers, so main-thread code applies its rules without asking. What is left here: the
 * data marker a sim payload's `dragonPlanetRules` is filled from, and whether talismans are there to read.
 *
 * Read through the bundle bridge, not an import: importing the data manager would copy it into the sim
 * bundle. Main thread only: a sim worker cannot see the host or the data manager.
 */

import { dataManager } from './bundle-bridge.js';
import { isTestServer } from './game-server.js';
import { hasTalismanData } from './patch-markers.js';

const PATCH_MARKER_ACTION = '/actions/combat/constellation_temple';

/**
 * Whether the game data is the post-patch data.
 * @param {Object|null|undefined} clientData - initClientData
 * @returns {boolean} True when the Constellation Temple action is present
 */
export function hasPatchGameData(clientData) {
    return Boolean(clientData?.actionDetailMap?.[PATCH_MARKER_ACTION]);
}

/**
 * Whether talismans and belts exist: the test server, or live game data carrying the talisman line table.
 * @returns {boolean}
 */
export function talismansActive() {
    return isTestServer() || hasTalismanData(dataManager()?.getInitClientData?.()?.talismanModifierDetailMap);
}
