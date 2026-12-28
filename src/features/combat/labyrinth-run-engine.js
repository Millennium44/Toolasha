/**
 * Everything the Lab Sim's Run tab needs from the labyrinth modules, as one object.
 *
 * The combat library owns it (rollup.config.js `singletonOwnership`): the route planner and the labyrinth records are
 * already there, so the Run tab, which lives in the sim interface library, reaches them through this object rather
 * than compiling a second copy of each.
 */

import { floorModelFacts, floorTallyDrift } from './labyrinth-floor-model.js';
import { buildChanceTable } from './labyrinth-chance-table.js';
import { RUN_ENDS, STEADY_RUNS, compareRuns, simulateRuns } from './labyrinth-run-sim.js';
import { usualBeacons } from './labyrinth-beacon-usual.js';
import { measuredRuns, preserveChance } from './labyrinth-run-ledger-math.js';
import {
    SUPPLY_HRIDS,
    entrySupplyCounts,
    estimateRestockCost,
    labCapacity,
    readSupplyCounts,
    resolveSupplyHrids,
} from './labyrinth-supplies.js';
import { countedBeforePatch, labyrinthRulesNow } from './labyrinth-rules.js';
import { labyrinthPickedCrates } from '../../utils/labyrinth-session.js';

export default {
    floorModelFacts,
    floorTallyDrift,
    buildChanceTable,
    RUN_ENDS,
    STEADY_RUNS,
    compareRuns,
    simulateRuns,
    usualBeacons,
    measuredRuns,
    preserveChance,
    SUPPLY_HRIDS,
    entrySupplyCounts,
    estimateRestockCost,
    labCapacity,
    readSupplyCounts,
    resolveSupplyHrids,
    countedBeforePatch,
    labyrinthRulesNow,
    labyrinthPickedCrates,
};
