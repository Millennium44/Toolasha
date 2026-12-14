/**
 * Pure, dependency-light markers of the test-patch features in the game data, safe to import from a sim worker
 * (no data manager). The feature gates in patch-gate.js build on these.
 *
 * Talismans: `talismanModifierDetailMap` is the table of every talisman line, sent only by a client whose game
 * has talismans. The belt hrids were renamed between test builds (BELT_ITEMS vs RENAMED_BELT_ITEMS), so an item
 * hrid is not a stable marker; the line table is what every talisman feature reads and cannot work without.
 * Whether live sends it absent or empty before the patch is unverified; either way it reads as "no talismans".
 */

import { isTestServer } from './game-server.js';

/**
 * @param {Object|null|undefined} modifierDetailMap - `talismanModifierDetailMap` from init_client_data
 * @returns {boolean} True when the game data carries at least one talisman line
 */
export function hasTalismanData(modifierDetailMap) {
    return (
        Boolean(modifierDetailMap) && typeof modifierDetailMap === 'object' && Object.keys(modifierDetailMap).length > 0
    );
}

/**
 * Whether talismans and belts exist for a run holding this line table: the test server, or game data carrying
 * them (live once the patch ships). Pure in its argument apart from the host test.
 * @param {Object|null|undefined} modifierDetailMap - `talismanModifierDetailMap`
 * @returns {boolean}
 */
export function talismansEnabledFor(modifierDetailMap) {
    return isTestServer() || hasTalismanData(modifierDetailMap);
}
