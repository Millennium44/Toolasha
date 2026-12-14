/**
 * Whether the 2026-12-04 / 12-06 / 12-13 game patch rules apply to this client.
 *
 * The patch reached the test server first and will reach live as a data change: the Constellation patch
 * added the Constellation Temple to the game data. So the rules are on when the host is the test server or
 * when the game data carries the Temple. Read at the point of use, never cached.
 *
 * Read through the bundle bridge, not an import: importing the data manager would copy it into the sim
 * bundle. Main thread only: a sim worker cannot see the host or the data manager and must take the game-data
 * payload's `dragonPlanetRules` instead (see engine/patch-rules.js), which the adapter fills from here.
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

/**
 * Whether the patch rules apply right now.
 * @returns {boolean} True on the test server or once live data carries the patch
 */
export function patchRulesActive() {
    return isTestServer() || hasPatchGameData(dataManager()?.getInitClientData?.());
}
