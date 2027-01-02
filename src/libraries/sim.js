/**
 * Combat Simulator Library
 *
 * The battle engine, on its own: the adapter, the runners, the worker source and the modules the interface shares
 * with them. The Combat Sim and Lab Sim panels are the simui library, which loads right after this one and fills
 * the same `Toolasha.Sim`.
 *
 * It is by a wide margin the largest thing in the script — about a megabyte of
 * source, roughly half of what the combat bundle used to be — and four features
 * across three bundles reach into it: the labyrinth clear-rate model, task
 * profit, the build score, and the simulator's own interface.
 *
 * Bundled with each of them it was **copied into each of them**, which is how
 * the combat and UI bundles both ended up within a few kilobytes of the 2 MB
 * ceiling while carrying the same `Monster` class twice over. Here it is loaded
 * once and referenced.
 *
 * Exports to: window.Toolasha.Sim
 */

import * as combatSimAdapter from '../features/combat-sim/combat-sim-adapter.js';
import * as abilityTimingCalculator from '../features/combat-sim/ability-timing-calculator.js';
import * as combatSimRunner from '../features/combat-sim/combat-sim-runner.js';
import * as wilson from '../features/combat-sim/engine/wilson.js';
import * as gameData from '../features/combat-sim/engine/game-data.js';
import Monster from '../features/combat-sim/engine/monster.js';
// Published as whole namespaces: the Switch weapon panel (combat bundle) and the simui library both read them, and
// the simui library may read any export
import * as upgradeAdvisor from '../features/combat-sim/upgrade-advisor.js';
import * as foodOptimizer from '../features/combat-sim/food-optimizer.js';
import * as selfEnhanceLadder from '../features/combat-sim/self-enhance-ladder.js';
import * as simPerformanceSettings from '../features/combat-sim/sim-performance-settings.js';
import * as taskDamageMode from '../features/combat-sim/engine/task-damage-mode.js';
import * as rng from '../features/combat-sim/engine/rng.js';
// Named import, so the rest of the module still tree-shakes out (only the combat bundle reads it)
import { buildGuidePlan } from '../features/combat-sim/build-guide.js';
// Modules the simui library shares with this one (simUiCrossingGlobals in rollup.config.js). Each name here must be
// the global that map gives it, or the simui library reads undefined.
import * as patchGate from '../utils/patch-gate.js';
import * as patchMarkers from '../utils/patch-markers.js';
import * as mirrorRoute from '../utils/mirror-route.js';
import * as ironcowValuation from '../utils/ironcow-valuation.js';
import * as abilityLevelStep from '../utils/ability-level-step.js';
import * as achievementCombatBuffs from '../utils/achievement-combat-buffs.js';
import * as talismanBonuses from '../utils/talisman-bonuses.js';
import * as combatActions from '../utils/combat-actions.js';
import * as talismanLineSets from '../utils/talisman-line-sets.js';
import * as talismanBeltAliases from '../utils/talisman-belt-aliases.js';
import * as enhancementParamsSource from '../features/enhancement/enhancement-params-source.js';
import * as guildTokenValue from '../features/guild/guild-token-value.js';
import * as labyrinthFormulas from '../features/combat/labyrinth-formulas.js';
import * as labTokenBuffs from '../features/combat-sim/lab-token-buffs.js';
import * as allZonesRunner from '../features/combat-sim/all-zones-runner.js';
import * as upgradeFold from '../features/combat-sim/upgrade-fold.js';
import * as extraBuffs from '../features/combat-sim/engine/extra-buffs.js';
import * as simResult from '../features/combat-sim/engine/sim-result.js';
import * as sameFight from '../features/combat-sim/same-fight.js';
import * as loadoutEquipment from '../utils/loadout-equipment.js';
import * as earlyStop from '../features/combat-sim/early-stop.js';
import * as yieldToBrowser from '../utils/yield-to-browser.js';
import * as triggerTuning from '../features/combat-sim/trigger-tuning.js';
import * as upgradeCheckpoint from '../features/combat-sim/upgrade-checkpoint.js';
import * as simTalismanEdit from '../features/combat-sim/sim-talisman-edit.js';
import * as talismanUpgradeCandidates from '../features/combat-sim/talisman-upgrade-candidates.js';
import * as abilityOrder from '../features/combat-sim/ability-order.js';
import * as directEnhancementCost from '../features/combat-sim/direct-enhancement-cost.js';
import * as labyrinthLevelFinder from '../features/combat-sim/labyrinth-level-finder.js';
import * as skillingSimHelpers from '../features/combat-sim/skilling-sim-helpers.js';
import * as skillingGearCandidates from '../features/combat-sim/skilling-gear-candidates.js';
import * as labyrinthUpgradeLevels from '../features/combat-sim/labyrinth-upgrade-levels.js';
import * as enginePlayer from '../features/combat-sim/engine/player.js';
import * as engineTalismanCombat from '../features/combat-sim/engine/talisman-combat.js';

// Export to global namespace
const toolashaRoot = window.Toolasha || {};
window.Toolasha = toolashaRoot;

if (typeof unsafeWindow !== 'undefined') {
    unsafeWindow.Toolasha = toolashaRoot;
}

toolashaRoot.Sim = {
    combatSimAdapter,
    // The ability tooltip's effective cooldown/cast time. Its home is here because
    // it reconstructs a Player; the combat bundle reads it through this global.
    abilityTimingCalculator,
    combatSimRunner,
    wilson,
    gameData,
    upgradeAdvisor,
    foodOptimizer,
    buildGuide: { buildGuidePlan },
    selfEnhanceLadder,
    simPerformanceSettings,
    taskDamageMode,
    rng,
    // The class itself, not a namespace around it. A default import compiles to
    // the global value directly — `import Monster from …` becomes
    // `Toolasha.Sim.monster` — so wrapping it hands a `{default}` object to
    // every `new Monster(...)` in the script.
    monster: Monster,
    // Shared with the simui library (simUiCrossingGlobals in rollup.config.js)
    patchGate,
    patchMarkers,
    mirrorRoute,
    ironcowValuation,
    abilityLevelStep,
    achievementCombatBuffs,
    talismanBonuses,
    combatActions,
    talismanLineSets,
    talismanBeltAliases,
    enhancementParamsSource,
    guildTokenValue,
    labyrinthFormulas,
    labTokenBuffs,
    allZonesRunner,
    upgradeFold,
    extraBuffs,
    simResult,
    sameFight,
    loadoutEquipment,
    earlyStop,
    yieldToBrowser,
    triggerTuning,
    upgradeCheckpoint,
    simTalismanEdit,
    talismanUpgradeCandidates,
    abilityOrder,
    directEnhancementCost,
    labyrinthLevelFinder,
    skillingSimHelpers,
    skillingGearCandidates,
    labyrinthUpgradeLevels,
    enginePlayer,
    engineTalismanCombat,
};

console.log('[Toolasha] Sim library loaded');
