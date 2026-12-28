/**
 * `compareRuns` between tables that were simulated apart, as the Run tab's crate rows are: every fight probe is a finite
 * number of tries, so two tables of one setup never agree exactly. Every setup and curve here is made up.
 */

import { describe, expect, test } from 'vitest';

import { buildChanceTable } from './labyrinth-chance-table.js';
import { compareRuns } from './labyrinth-run-sim.js';

const ORC = '/monsters/orc';
const IMP = '/monsters/imp';
const OGRE = '/monsters/ogre';
const COOKING = '/skills/cooking';
const BREWING = '/skills/brewing';
const SUBJECTS = [ORC, IMP, OGRE, COOKING, BREWING];

const SETUP = {
    monsters: [ORC, IMP, OGRE],
    skills: [COOKING, BREWING],
    supplies: { torch: 150, shroud: 6, beacon: 8 },
    torchPreserve: 0.2,
    shroudTier: 'expert',
    beaconReach: 13,
    rewardRules: { explorerPatch: true, purityRunes: true },
    prices: { torch: 10, shroud: 100, beacon: 50, crates: 1000 },
};
const SETTINGS = { rushFloor: 0, pathPct: 20, unknownMode: 'shroud', beaconCount: 0, pathCap: 3 };

describe('compareRuns across separately simulated tables', () => {
    const MONSTERS = [ORC, IMP, OGRE];
    const setup = { ...SETUP, supplies: { torch: 30, shroud: 2, beacon: 3 } };
    const skip = Object.fromEntries(SUBJECTS.map((subject, i) => [subject, 55 + 4 * i]));
    const settings = { ...SETTINGS, skipLevels: skip };
    const truth = (level, subject, lift) => 1 / (1 + Math.exp((level - lift - 55 - 4 * SUBJECTS.indexOf(subject)) / 8));

    /** A table as one simulation of the setup gives it: every fight probe is a finite number of tries */
    const simulated = (seed, lift = 0) => {
        let state = seed * 2654435761;
        const draw = () => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return state / 4294967296;
        };
        return buildChanceTable({
            monsters: MONSTERS,
            skills: SETUP.skills,
            maxLevel: 140,
            focusChance: 0.2,
            probeFight: (subject, level) => {
                const p = truth(level, subject, lift);
                const tries = Math.min(2000, Math.max(100, Math.ceil(p * (1 - p) * 9604)));
                let won = 0;
                for (let i = 0; i < tries; i++) if (draw() < p) won++;
                return { chance: won / tries, seconds: 60 };
            },
            probeSkill: (subject, level) => ({ chance: truth(level, subject, lift), seconds: 60 }),
        });
    };
    const anyClear = (row) => Object.values(row.differences).some((gap) => gap.clear);
    const compare = async (one, other) => {
        const base = { setup, settings, table: one, runs: 200, seed: 7 };
        return (await compareRuns(base, [{ label: 'row', table: other }])).rows[0];
    };

    let called = 0;
    let compared = 0;

    // Twenty pairs of tables, in batches that each fit a test's time limit
    test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])('one setup against itself, batch %i', async (batch) => {
        for (let i = batch * 2; i < batch * 2 + 2; i++) {
            const row = await compare(await simulated(2 * i + 1), await simulated(2 * i + 2));
            expect(row.judged).toBe(true);
            if (anyClear(row)) called++;
            compared++;
        }
    });

    test('that is no clear difference in at least 19 of 20', () => {
        expect(compared).toBe(20);
        expect(called).toBeLessThanOrEqual(1);
    });

    test('a crate better by some levels, in the fights and the skip levels, still reads clear', async () => {
        const plenty = { ...setup, supplies: { torch: 150, shroud: 2, beacon: 3 } };
        const base = { setup: plenty, settings, table: await simulated(1), runs: 200, seed: 7 };
        const better = Object.fromEntries(Object.entries(skip).map(([subject, level]) => [subject, level + 15]));
        const table = await simulated(2, 15);
        const { rows } = await compareRuns(base, [
            { label: 'row', table, settings: { ...settings, skipLevels: better } },
        ]);
        expect(rows[0].differences.depth.clear).toBe(true);
        expect(rows[0].differences.depth.mean).toBeGreaterThan(0.25);
    });
});
