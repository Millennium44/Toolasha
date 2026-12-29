/**
 * Test files that GitHub runs and this PC does not, except when asked.
 *
 * They play thousands of simulated fights and take minutes of a processor the live game shares. Every push to main
 * goes through a full run on GitHub first (scripts/gates.sh), which holds them; a local run leaves them out unless
 * `GATES_TESTS=local` is set (the run before a release) or the file is named on the command line.
 * See scripts/github-only.mjs. `scripts/github-only.test.js` fails when an entry here names no file.
 */
export default [
    'src/features/combat/labyrinth-run-sim.noise.test.js',
    'src/features/combat/labyrinth-run-walkers.short-torches.test.js',
    'src/features/combat-sim/leveling-route-combat.engine.test.js',
    'src/features/combat-sim/route-stage-rates.test.js',
];
