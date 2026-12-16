/**
 * Test-Server Rules Library
 *
 * Data only: the patch the Combat Sim lays over a copy of the live game data when "Simulate with test-server rules"
 * is on (see features/combat-sim/test-rules.js). Kept out of the sim libraries so their size does not carry it, and
 * loaded last: it imports nothing, and a failure here leaves every other library untouched (the setting then says the
 * data did not load). The patch stays a JSON string until the setting first asks for it.
 *
 * Exports to: window.Toolasha.Testrules
 */

import { TEST_RULES_PATCH_JSON, TEST_RULES_ONLY_HRIDS } from '../features/combat-sim/test-rules-patch.data.js';

const toolashaRoot = window.Toolasha || {};
window.Toolasha = toolashaRoot;

if (typeof unsafeWindow !== 'undefined') {
    unsafeWindow.Toolasha = toolashaRoot;
}

// onlyHrids: the items, abilities and zones only the test server has, which the sim runner and the roster refuse to
// carry onto live data
toolashaRoot.Testrules = { patchJson: TEST_RULES_PATCH_JSON, onlyHrids: TEST_RULES_ONLY_HRIDS };

console.log('[Toolasha] Test-server rules library loaded');
