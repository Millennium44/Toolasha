/**
 * The Dragon Planet combat rules (2026-12-04 test-server patch) must leave the live server's runs exactly as
 * they were. These pins were taken on the engine BEFORE those rules were built (main 023f0eb35), with the flag
 * off, for a seeded hour of a tank party in a zone with thorns, retaliation, crits, Smite, Shatter, Shield Bash,
 * Provoke, a stun ability and (in the test-server shape) a charged Dragonbreath. A change here means a live
 * number moved.
 */

import { describe, test, expect, afterEach } from 'vitest';

import CombatSimulator from './combat-simulator.js';
import { setGameData } from './game-data.js';
import Player from './player.js';
import { clearSimRng, seedSimRng } from './rng.js';
import Zone from './zone.js';
import { ONE_SECOND, ZONE_HRID, digest, fnv, gameData, tank } from './dragon-planet.fixture.js';

function run(seed, data) {
    setGameData(data);
    seedSimRng(seed);
    const zone = new Zone(ZONE_HRID, 0);
    const players = [tank(Player, { hrid: 'tank' }), tank(Player, { hrid: 'second' })];
    for (const player of players) player.zoneBuffs = zone.buffs;
    const simulator = new CombatSimulator(players, zone);
    return simulator.simulate(3600 * ONE_SECOND);
}

afterEach(() => {
    clearSimRng();
    setGameData(null);
});

describe('flag off: live results are what they were before the Dragon Planet rules', () => {
    test.each([
        ['live data shapes', { live: true, rules: false }, 1, '5335dd92'],
        ['live data shapes', { live: true, rules: false }, 77, '79b691ac'],
        ['test-server data shapes', { live: false, rules: false }, 1, 'dc5df60a'],
        ['host fallback (no flag in the payload)', { live: true }, 5, '986c669f'],
    ])('%s, seed %s', (_label, options, seed, pin) => {
        const result = run(seed, gameData(options));
        const text = digest(result);
        expect(result.encounters).toBeGreaterThan(10);
        expect(fnv(text)).toBe(pin);
    });
});
