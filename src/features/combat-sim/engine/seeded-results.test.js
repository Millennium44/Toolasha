/**
 * Whole seeded results, pinned: a change meant only to make the engine faster must not move a digit.
 *
 * Each case runs a seeded fight and hashes the entire SimResult plus the next number of every random stream, so an
 * extra, missing or reordered draw shows as well. The pins were taken from the engine before the 2026-12-26 speed
 * work. A change that means to alter results (a mechanic, a game patch) has to update them: run the file, read the
 * new hashes off the failures, and say in the commit why they moved.
 *
 * The fights are in seeded-fight.fixture.js.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { fnv } from './dragon-planet.fixture.js';
import { setGameData } from './game-data.js';
import { simulateGuildCombat } from './guild-combat-simulator.js';
import { clearSimRng, random, randomSetup, randomSpawn } from './rng.js';
import {
    BULWARK,
    CURSER,
    DUNGEON,
    FLAIL,
    FRAIL,
    GAME_DATA,
    HEALER,
    PARRIER,
    PIERCER,
    SPEAR,
    TALISMANS,
    TRIDENT,
    dto,
    run,
} from './seeded-fight.fixture.js';

/**
 * Figures added since the pins were taken: they only watch the fight, so leaving them out keeps the old hashes as
 * the proof that recording them moved nothing. Each is checked in its own test file.
 */
const WATCHERS = new Set([
    'lowHealthTime', // low-health-clock.test.js
    'damageHelped', // damage-credit.test.js
]);

/** Everything the run returned but the watchers and the wall clock, and the next draw of each stream, as one hash */
function pin(result) {
    const text = JSON.stringify([result, random(), randomSpawn(), randomSetup()], (key, value) =>
        key === 'timestamp' || WATCHERS.has(key) ? undefined : value
    );
    return fnv(text);
}

/** The damage sources a run used, over every attacker and target */
function sources(result) {
    const names = Object.values(result.attacks).flatMap((byTarget) => Object.values(byTarget).flatMap(Object.keys));
    return new Set(names);
}

const died = (result) => Object.keys(result.deaths).some((hrid) => hrid.startsWith('player'));

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('seeded results do not move', () => {
    test('solo zone with food and a drink', () => {
        const result = run({ party: [SPEAR], hours: 5 });
        expect(result.encounters).toBeGreaterThan(100);
        expect(Object.keys(result.consumablesUsed.player1)).toEqual(expect.arrayContaining(['/items/coffee']));
        expect(pin(result)).toBe('54520ced');
    });

    test('three-player zone', () => {
        const result = run({ party: [BULWARK, TRIDENT, CURSER], tier: 1 });
        expect([...sources(result)]).toEqual(expect.arrayContaining(['blaze', 'physicalThorns', 'retaliation']));
        expect(pin(result)).toBe('2d63abca');
    });

    test('five-player dungeon with parry, mayhem, pierce, fury and weaken', () => {
        const result = run({ party: [BULWARK, HEALER, PARRIER, SPEAR, PIERCER], zone: DUNGEON });
        expect(result.dungeonsCompleted).toBeGreaterThan(2);
        expect(result.hitpointsGained.player3.parry ?? result.hitpointsGained.player1.parry).toBeGreaterThan(0);
        expect(pin(result)).toBe('8830aed2');
    });

    test('dungeon with deaths and wipes', () => {
        const result = run({ party: [FRAIL, FLAIL], zone: DUNGEON, tier: 1 });
        expect(result.dungeonsFailed).toBeGreaterThan(2);
        expect(died(result)).toBe(true);
        expect(pin(result)).toBe('81404bc7');
    });

    test('zone with deaths and respawns, task damage on', () => {
        const result = run({ party: [FRAIL], tier: 1, mode: 'everyFight' });
        expect(died(result)).toBe(true);
        expect(pin(result)).toBe('4146aea2');
    });

    test('every talisman special at once', () => {
        const party = [BULWARK, FLAIL, TRIDENT];
        const result = run({ party, tier: 1, mechanics: TALISMANS });
        const pinned = pin(result);
        expect(pinned).toBe('b1953ea2');
        expect(pin(run({ party, tier: 1 }))).not.toBe(pinned);
    });

    test('the rules before the Dragon Planet patch', () => {
        expect(pin(run({ party: [PARRIER, PIERCER], rules: false, mechanics: TALISMANS }))).toBe('a1ad6e00');
    });

    test('labyrinth room, won and lost', () => {
        const won = run({ party: [dto('fury_spear', ['frenzy', 'puncture'], { food: false })], room: 60 });
        expect(won.encounters).toBeGreaterThan(10);
        expect(pin(won)).toBe('e61bc838');
        const lost = run({ party: [dto('mayhem_flail', ['stunning_blow'], { food: false })], room: 160 });
        expect(lost.labyAttemptCount).toBeGreaterThan(lost.encounters);
        expect(pin(lost)).toBe('bb6e4689');
    });

    test.each([
        [true, '9e59b160'],
        [false, 'b2d24500'],
    ])('guild trial, players reset between tiers: %s', (resetBetweenTiers, expected) => {
        setGameData(GAME_DATA);
        // Far above what they fight, so the trial clears a few tiers and the reset has something to reset
        const strong = (source) =>
            Object.fromEntries(Object.entries(source).map(([k, v]) => [k, k.endsWith('Level') ? v * 6 : v]));
        const members = [BULWARK, TRIDENT, HEALER, SPEAR, PIERCER, CURSER].map((source, index) => ({
            name: `m${index}`,
            dto: { ...strong(source), hrid: `player${index + 1}` },
        }));
        const scenario = {
            kind: 'combat',
            trialHrid: '/guild_combat/badger',
            startTier: 1,
            resetBetweenTiers,
            seconds: 1200,
            runs: 2,
            seed: 11,
            members,
        };
        const attempts = simulateGuildCombat(scenario, () => {}, true);
        expect(attempts[0].tiers.length).toBeGreaterThan(1);
        expect(pin(attempts)).toBe(expected);
    });
});
