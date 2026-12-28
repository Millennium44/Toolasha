/**
 * Who asks a run for the Effective DPS record (`creditDamage`). It is off by default, so a view that shows a whole
 * result and forgets to ask would lose the row without a word. Every caller is listed here with whether it shows one;
 * a new caller, or a new place the Combat Sim takes a result from, fails until it is.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..');

/** Calls of `runSimulation` per file, and how many of them show their result in full */
const CALLERS = {
    'features/combat-sim/combat-sim-ui.js': { calls: 1, shown: 1 }, // Simulate: Results, history, baseline, compare
    // The rest read rates off the result and drop it
    'features/combat-sim/build-search-view.js': { calls: 1, shown: 0 },
    'features/combat-sim/food-optimizer.js': { calls: 1, shown: 0 },
    'features/combat-sim/leveling-route-combat.js': { calls: 1, shown: 0 },
    'features/combat-sim/talisman-belt-run.js': { calls: 1, shown: 0 },
    'features/combat-sim/talisman-line-ranking.js': { calls: 1, shown: 0 },
    'features/combat-sim/trigger-optimizer.js': { calls: 1, shown: 0 },
    'features/combat-sim/upgrade-advisor.js': { calls: 1, shown: 0 },
    'features/combat-sim/verify-runner.js': { calls: 2, shown: 0 },
    'features/combat/combat-replay-check.js': { calls: 1, shown: 0 },
    'features/tasks/task-profit-display.js': { calls: 1, shown: 0 },
    'features/tasks/task-zone-progress.js': { calls: 1, shown: 0 },
};
/** Files that hand `runSimulation` on under another name, and none of whose runs is shown in full */
const HANDED_ON = [
    'features/combat-sim/build-search-runner.js',
    'features/combat-sim/lab-talisman-rows.js',
    'features/combat-sim/leveling-route-combat.js',
    'features/combat-sim/route-stage-rates.js',
    'features/combat-sim/talisman-line-ranking-ui.js',
    'features/combat-sim/upgrade-advisor.js',
    'features/combat-sim/weapon-switch.js',
    'features/combat-sim/zone-rate-sim.js',
];

const files = readdirSync(SRC, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /(?<!\.test|\.fixture)\.js$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({ name: relative(SRC, path).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }))
    .map(({ name, text }) => ({ name, text: text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '') }));
const count = (text, pattern) => (text.match(pattern) || []).length;

test('every caller of runSimulation is listed, and asks for the record exactly where it shows the result', () => {
    const found = {};
    for (const { name, text } of files) {
        const calls = count(text, /(?<!function )\brunSimulation\(/g);
        if (calls) found[name] = { calls, shown: count(text, /creditDamage: true/g) };
    }
    expect(found).toEqual(CALLERS);
});

test('no other file passes runSimulation on unseen', () => {
    const passing = files
        .filter(({ text }) => /\brunSimulation\b(?!\()/.test(text.replace(/^import[\s\S]*?from .*$/gm, '')))
        .map(({ name }) => name);
    expect(passing.sort()).toEqual(HANDED_ON);
});

test('the Combat Sim shows no result but the one its Simulate button ran', () => {
    const { text } = files.find(({ name }) => name === 'features/combat-sim/combat-sim-ui.js');
    const sources = [...text.matchAll(/this\._lastSimResult = ([^;]+);/g)].map((match) => match[1]);
    expect(new Set(sources)).toEqual(new Set(['null', 'simResult', 'activeEntry.simResult']));
    expect(sources.filter((source) => source === 'simResult')).toHaveLength(1);
    expect(count(text, /_simHistory\.(push|unshift)\(/g)).toBe(1);
});
