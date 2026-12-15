/**
 * Holding a labyrinth run as one session — see the module note for why the
 * roster-based session key breaks per room.
 */

import { describe, test, expect } from 'vitest';
import {
    newLabyrinthSessionState,
    noteLabyrinthUpdate,
    labyrinthSessionKey,
    labyrinthRunStamp,
    labyrinthCratesInForce,
} from './labyrinth-session.js';
import { buildLabyrinthUpdated } from '../__fixtures__/wire/labyrinth.js';

describe('naming a run from startedAt', () => {
    test('the nanosecond and millisecond forms the server sends name the same run', () => {
        const opening = buildLabyrinthUpdated('entry').labyrinth.startedAt;
        const later = buildLabyrinthUpdated('roomClearReveal').labyrinth.startedAt;
        expect(opening).not.toBe(later);
        expect(labyrinthRunStamp(opening)).toBe(labyrinthRunStamp(later));
        const state = newLabyrinthSessionState();
        noteLabyrinthUpdate(state, buildLabyrinthUpdated('entry'));
        const key = labyrinthSessionKey(state, null);
        noteLabyrinthUpdate(state, buildLabyrinthUpdated('roomClearReveal'));
        expect(labyrinthSessionKey(state, null)).toBe(key);
    });

    test('a sub-millisecond fraction rounds to the millisecond the way the server does', () => {
        // Measured live 2026-12-15: the opening message spells .854633075, every later one .855
        expect(labyrinthRunStamp('2026-12-15T14:50:25.854633075Z')).toBe(labyrinthRunStamp('2026-12-15T14:50:25.855Z'));
        // Exactly half a millisecond rounds up; just under stays down
        expect(labyrinthRunStamp('2026-12-15T14:50:25.8545Z')).toBe(labyrinthRunStamp('2026-12-15T14:50:25.855Z'));
        expect(labyrinthRunStamp('2026-12-15T14:50:25.854499999Z')).toBe(labyrinthRunStamp('2026-12-15T14:50:25.854Z'));
        // A carry runs into the next second
        expect(labyrinthRunStamp('2026-12-15T14:50:25.9996Z')).toBe(labyrinthRunStamp('2026-12-15T14:50:26.000Z'));
        expect(labyrinthRunStamp('2026-12-15T23:59:59.999999999Z')).toBe(labyrinthRunStamp('2026-12-16T00:00:00Z'));
        // Two genuinely different runs one second apart stay apart
        expect(labyrinthRunStamp('2026-12-15T14:50:25.854633075Z')).not.toBe(
            labyrinthRunStamp('2026-12-15T14:50:26.854633075Z')
        );
    });

    test('a different run is a different name; no stamp is no name; a non-date stamp is kept as is', () => {
        expect(labyrinthRunStamp('2026-10-12T21:36:06.404Z')).not.toBe(labyrinthRunStamp('2026-11-02T00:09:55.006Z'));
        expect(labyrinthRunStamp(undefined)).toBe('');
        expect(labyrinthRunStamp('')).toBe('');
        expect(labyrinthRunStamp('t1')).toBe('t1');
    });
});

describe('tracking whether a run is active', () => {
    test('not in a labyrinth falls back to the roster-based key', () => {
        const state = newLabyrinthSessionState();
        expect(labyrinthSessionKey(state, 'roster|123')).toBe('roster|123');
    });

    test('an active run overrides the roster-based key', () => {
        const state = newLabyrinthSessionState();
        noteLabyrinthUpdate(state, { labyrinth: { isActive: true, startedAt: 't1' } });

        expect(labyrinthSessionKey(state, 'roster|123')).toBe('labyrinth|t1');
    });

    test('the key stays the same across every room of the run', () => {
        const state = newLabyrinthSessionState();
        noteLabyrinthUpdate(state, { labyrinth: { isActive: true, startedAt: 't1', currentFloor: 1 } });
        const first = labyrinthSessionKey(state, 'roster|123');

        noteLabyrinthUpdate(state, { labyrinth: { isActive: true, startedAt: 't1', currentFloor: 2 } });
        expect(labyrinthSessionKey(state, 'roster|456')).toBe(first);
    });

    test('isActive going false ends the run and returns to the roster-based key', () => {
        const state = newLabyrinthSessionState();
        noteLabyrinthUpdate(state, { labyrinth: { isActive: true, startedAt: 't1' } });
        noteLabyrinthUpdate(state, { labyrinth: { isActive: false } });

        expect(labyrinthSessionKey(state, 'roster|123')).toBe('roster|123');
    });

    test('a message naming no labyrinth at all also ends the run', () => {
        const state = newLabyrinthSessionState();
        noteLabyrinthUpdate(state, { labyrinth: { isActive: true, startedAt: 't1' } });
        noteLabyrinthUpdate(state, {});

        expect(labyrinthSessionKey(state, 'roster|123')).toBe('roster|123');
    });

    test('a second run gets a different key than the first', () => {
        const state = newLabyrinthSessionState();
        noteLabyrinthUpdate(state, { labyrinth: { isActive: true, startedAt: 't1' } });
        const first = labyrinthSessionKey(state, null);
        noteLabyrinthUpdate(state, { labyrinth: { isActive: false } });

        noteLabyrinthUpdate(state, { labyrinth: { isActive: true, startedAt: 't2' } });
        expect(labyrinthSessionKey(state, null)).not.toBe(first);
    });
});

describe('labyrinthCratesInForce', () => {
    const setting = {
        labyrinthTeaCrateHrid: '/items/basic_tea_crate',
        labyrinthCoffeeCrateHrid: '/items/basic_coffee_crate',
        labyrinthFoodCrateHrid: '/items/basic_food_crate',
    };
    const run = {
        teaCrateItemHrid: '/items/expert_tea_crate',
        coffeeCrateItemHrid: '/items/expert_coffee_crate',
        foodCrateItemHrid: '',
    };

    test('an open run keeps the crates it was entered with, an empty slot included', () => {
        expect(labyrinthCratesInForce({ labyrinth: { isActive: true, ...run }, characterSetting: setting })).toEqual({
            tea: '/items/expert_tea_crate',
            coffee: '/items/expert_coffee_crate',
            food: '',
        });
    });

    test('an ended run, whose record keeps its crates, gives way to the ones picked for the next', () => {
        expect(labyrinthCratesInForce({ labyrinth: { isActive: false, ...run }, characterSetting: setting })).toEqual({
            tea: '/items/basic_tea_crate',
            coffee: '/items/basic_coffee_crate',
            food: '/items/basic_food_crate',
        });
    });

    test('no run this login, or nothing loaded yet', () => {
        expect(labyrinthCratesInForce({ labyrinth: null, characterSetting: setting }).tea).toBe(
            '/items/basic_tea_crate'
        );
        expect(labyrinthCratesInForce(null)).toEqual({ tea: '', coffee: '', food: '' });
    });
});
