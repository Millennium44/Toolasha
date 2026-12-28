/**
 * Refits the chance a dungeon wave is drawn from a lower spawn table from recorded live waves, and holds the
 * engine's rate to what they support. The likelihood of a roster is exact: the chance `Zone.getNextWave`'s draw
 * loop produces it from each table, so a roster several tables could make counts for what it is worth.
 */
import { describe, test, expect } from 'vitest';

import census from '../__fixtures__/dungeon-wave-rosters.js';
import { HIGHEST_TABLE_ONLY, LOWER_TABLE_RATE } from './zone.js';

const factorial = (n) => (n < 2 ? 1 : n * factorial(n - 1));

/** Chance one table's draw loop produces a roster (letters, sorted) */
function rosterChance(roster, { spawns, maxSpawnCount, maxTotalStrength }) {
    const totalRate = Object.values(spawns).reduce((sum, [rate]) => sum + rate, 0);
    const repeats = {};
    let chance = factorial(roster.length);
    let strength = 0;
    for (const letter of roster) {
        if (!spawns[letter]) return 0;
        const [rate, cost] = spawns[letter];
        chance *= rate / totalRate;
        strength += cost;
        repeats[letter] = (repeats[letter] || 0) + 1;
    }
    if (strength > maxTotalStrength || roster.length > maxSpawnCount) return 0;
    for (const count of Object.values(repeats)) chance /= factorial(count);
    if (roster.length === maxSpawnCount) return chance;
    // A short roster ended on a draw that broke the strength limit
    let overflow = 0;
    for (const [rate, cost] of Object.values(spawns)) {
        if (strength + cost > maxTotalStrength) overflow += rate / totalRate;
    }
    return chance * overflow;
}

/** Every recorded roster as its count and its chance under each eligible table, lowest first */
function wavesOf(zone) {
    const { tables, rosters } = census[zone];
    return Object.entries(rosters).flatMap(([lowerTables, list]) =>
        list.split(' ').map((entry) => {
            const [, roster, count] = entry.match(/^([a-z]*)(\d*)$/);
            const eligible = tables.slice(0, Number(lowerTables) + 1);
            return { count: Number(count || 1), chances: eligible.map((table) => rosterChance(roster, table)) };
        })
    );
}

function logLikelihood(waves, rate) {
    let sum = 0;
    for (const { count, chances } of waves) {
        const lower = chances.slice(0, -1).reduce((total, chance) => total + chance, 0);
        sum += count * Math.log((1 - rate * (chances.length - 1)) * chances.at(-1) + rate * lower);
    }
    return sum;
}

/** Twice the log-likelihood a rate loses to the best one; over 3.84 is outside the 95% interval */
function misfit(waves, rate) {
    let best = -Infinity;
    for (let candidate = 0.02; candidate < 0.4; candidate += 0.0005) {
        best = Math.max(best, logLikelihood(waves, candidate));
    }
    return 2 * (best - logLikelihood(waves, rate));
}

const pirate = wavesOf('pirate_cove');
const sinister = wavesOf('sinister_circus');
const both = [...pirate, ...sinister];
const temple = wavesOf('constellation_temple');
const total = (waves) => waves.reduce((sum, { count }) => sum + count, 0);

describe('the chance a dungeon wave comes from a lower table', () => {
    test('every recorded wave is a draw from one eligible table, and many are not from the highest', () => {
        expect([total(pirate), total(sinister)]).toEqual([2344, 923]);
        expect(both.filter(({ chances }) => chances.every((chance) => chance === 0))).toEqual([]);
        expect(total(both.filter(({ chances }) => chances.at(-1) === 0))).toBe(283);
    });

    test('the rate the engine uses fits each dungeon and both together', () => {
        for (const waves of [pirate, sinister, both]) expect(misfit(waves, LOWER_TABLE_RATE)).toBeLessThan(3.84);
    });

    test('a seventh, the rate used before, fits none of them', () => {
        for (const waves of [pirate, sinister]) expect(misfit(waves, 1 / 7)).toBeGreaterThan(6.6);
        expect(misfit(both, 1 / 7)).toBeGreaterThan(18);
    });
});

describe('Constellation Temple never draws a lower table', () => {
    test('every recorded wave with a choice can come from the highest table', () => {
        expect(HIGHEST_TABLE_ONLY.has('/actions/combat/constellation_temple')).toBe(true);
        expect(total(temple)).toBe(104);
        expect(temple.filter(({ chances }) => chances.at(-1) === 0)).toEqual([]);
    });

    test('drawing none from a lower table fits best, and an eighth does not fit', () => {
        const none = logLikelihood(temple, 0);
        for (const rate of [0.001, 0.01, 0.05]) expect(logLikelihood(temple, rate)).toBeLessThan(none);
        expect(2 * (none - logLikelihood(temple, LOWER_TABLE_RATE))).toBeGreaterThan(18);
    });

    test('the other dungeons keep their lower tables', () => {
        for (const zone of ['pirate_cove', 'sinister_circus', 'chimerical_den', 'enchanted_fortress']) {
            expect(HIGHEST_TABLE_ONLY.has(`/actions/combat/${zone}`)).toBe(false);
        }
    });
});
