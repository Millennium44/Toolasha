/**
 * Combat Simulator Library
 *
 * The battle engine, on its own.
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

import combatSim from '../features/combat-sim/combat-sim.js';
import labSim from '../features/combat-sim/lab-sim.js';
import combatSimUI, { profitGapMark } from '../features/combat-sim/combat-sim-ui.js';
import * as combatSimAdapter from '../features/combat-sim/combat-sim-adapter.js';
import * as abilityTimingCalculator from '../features/combat-sim/ability-timing-calculator.js';
import * as combatSimRunner from '../features/combat-sim/combat-sim-runner.js';
import * as wilson from '../features/combat-sim/engine/wilson.js';
import * as gameData from '../features/combat-sim/engine/game-data.js';
import Monster from '../features/combat-sim/engine/monster.js';
// Reached by the Switch weapon panel, which the combat bundle carries. Named imports, not namespaces, so the
// rest of each module still tree-shakes out of this bundle (it sits at the @require size ceiling).
import {
    getAbilityCombatStyle,
    getPlayerCombatStyle,
    hasCombatStats,
    isAbilityCompatible,
    meetsLevelRequirements,
    offensiveStyles,
    weaponStyleGroup,
    computeMetrics,
    saleTaxRateOf,
} from '../features/combat-sim/upgrade-advisor.js';
import { buildBuffDrinkPools } from '../features/combat-sim/food-optimizer.js';
import { buildGuidePlan } from '../features/combat-sim/build-guide.js';
import { MARKETPLACE_LOCATION } from '../features/combat-sim/self-enhance-ladder.js';
import { maxConcurrentSims } from '../features/combat-sim/sim-performance-settings.js';
import { TASK_DAMAGE_OFF, TASK_DAMAGE_PER_MONSTER } from '../features/combat-sim/engine/task-damage-mode.js';
import { createSeededDraw, deriveSeed, randomSeed } from '../features/combat-sim/engine/rng.js';

// Export to global namespace
const toolashaRoot = window.Toolasha || {};
window.Toolasha = toolashaRoot;

if (typeof unsafeWindow !== 'undefined') {
    unsafeWindow.Toolasha = toolashaRoot;
}

toolashaRoot.Sim = {
    combatSim,
    labSim,
    // The default export, plus the named profit mark the Switch weapon panel (combat bundle) imports from it
    combatSimUI: Object.assign(combatSimUI, { profitGapMark }),
    combatSimAdapter,
    // The ability tooltip's effective cooldown/cast time. Its home is here because
    // it reconstructs a Player; the combat bundle reads it through this global.
    abilityTimingCalculator,
    combatSimRunner,
    wilson,
    gameData,
    upgradeAdvisor: {
        getAbilityCombatStyle,
        getPlayerCombatStyle,
        hasCombatStats,
        isAbilityCompatible,
        meetsLevelRequirements,
        offensiveStyles,
        weaponStyleGroup,
        computeMetrics,
        saleTaxRateOf,
    },
    foodOptimizer: { buildBuffDrinkPools },
    buildGuide: { buildGuidePlan },
    selfEnhanceLadder: { MARKETPLACE_LOCATION },
    simPerformanceSettings: { maxConcurrentSims },
    taskDamageMode: { TASK_DAMAGE_OFF, TASK_DAMAGE_PER_MONSTER },
    rng: { createSeededDraw, deriveSeed, randomSeed },
    // The class itself, not a namespace around it. A default import compiles to
    // the global value directly — `import Monster from …` becomes
    // `Toolasha.Sim.monster` — so wrapping it hands a `{default}` object to
    // every `new Monster(...)` in the script.
    monster: Monster,
};

console.log('[Toolasha] Sim library loaded');
