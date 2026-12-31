/**
 * Combat Simulator Interface Library
 *
 * The Combat Sim and Lab Sim panels, and everything only they use (the party finder, the upgrade and trigger
 * views, the editor, the talisman rankings).
 *
 * Split from the engine library because the two together had reached 99.7% of the @require ceiling, with the
 * engine carried twice: once as code and once as the worker's source string. This library loads right after the
 * sim library and reaches back into it through `Toolasha.Sim.*` (simUiCrossingGlobals in rollup.config.js), so
 * the runner's cache and the performance settings stay single copies.
 *
 * Exports to: window.Toolasha.Sim (the same namespace the sim library fills, so no reader changes)
 */

import combatSim from '../features/combat-sim/combat-sim.js';
import labSim from '../features/combat-sim/lab-sim.js';
import combatSimUI, { profitGapMark } from '../features/combat-sim/combat-sim-ui.js';
import { exposeTestRulesDebug } from '../features/combat-sim/test-rules.js';
// For other scripts on the page: the modules this library already carries for its own panels. Only what reads is
// published; the roster, saved parties and tuner are picked by name so that none of their writers can be reached
import * as partyFinder from '../features/combat-sim/party-finder.js';
import * as partyTemplates from '../features/combat-sim/party-templates.js';
import { tuneTemplate, matchCombatLevels } from '../features/combat-sim/party-template-tuner.js';
import { loadRoster } from '../features/combat-sim/party-roster.js';
import { loadSavedParties, usableMembers } from '../features/combat-sim/party-saved.js';
import * as talismanBeltAdvisor from '../features/talismans/talisman-belt-advisor.js';
import * as talismanCoreAdvisor from '../features/talismans/talisman-core-advisor.js';
import * as talismanLineRanking from '../features/combat-sim/talisman-line-ranking.js';

// Merge into the namespace the sim library published; never replace it
const toolashaRoot = window.Toolasha || {};
window.Toolasha = toolashaRoot;

if (typeof unsafeWindow !== 'undefined') {
    unsafeWindow.Toolasha = toolashaRoot;
}

toolashaRoot.Sim = Object.assign(toolashaRoot.Sim || {}, {
    combatSim,
    labSim,
    // The default export, plus the named profit mark the Switch weapon panel (combat bundle) imports from it
    combatSimUI: Object.assign(combatSimUI, { profitGapMark }),
    partyFinder,
    partyTemplates,
    partyTemplateTuner: { tuneTemplate, matchCombatLevels },
    partyRoster: { loadRoster },
    partySaved: { loadSavedParties, usableMembers },
    talismanBeltAdvisor,
    talismanCoreAdvisor,
    talismanLineRanking,
});

// The test-server rules debug hooks (Toolasha.debug.testRulesBase, testRulesHashes) from load, not first panel build
exposeTestRulesDebug();

console.log('[Toolasha] Sim interface library loaded');
