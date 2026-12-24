import { describe, expect, test } from 'vitest';
import { battleOpening, battleSpan } from './fight-clock.js';

const SPAWNED = Date.parse('2026-12-23T20:00:00Z');

/** A `new_battle` whose monster spawned `s` seconds in; a hurt one is a battle restated by a reconnect */
const battle = (s, currentHitpoints = 100) => ({
    monsters: {
        0: { spawnTime: new Date(SPAWNED + s * 1000).toISOString(), currentHitpoints, maxHitpoints: 100 },
    },
});
const opening = (s, arrived, health) => battleOpening(battle(s, health), SPAWNED + arrived * 1000);

describe('how long a battle ran', () => {
    test('a late opening keeps its corrected start when the next one has no usable spawn time', () => {
        const first = opening(0, 0);
        const late = opening(20, 60);
        expect(battleSpan(first, late)).toBe(20_000);
        // A reconnect restates the battle with a monster already hurt
        const restated = opening(20, 65, 40);
        expect(restated.spawnAt).toBeNull();
        expect(battleSpan(late, restated)).toBe(45_000);
    });

    test('without spawn times it is the time between the two arrivals', () => {
        expect(battleSpan(opening(0, 0, 40), opening(0, 7, 40))).toBe(7000);
    });
});
