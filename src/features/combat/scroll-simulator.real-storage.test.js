/**
 * A scroll selection still queued in the store's debounce when the character is switched away and back must be what
 * this tab shows and saves, not the older one read from disk. Runs the real core/storage.js over a fake IndexedDB.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

const world = vi.hoisted(() => ({ id: 'char1', handlers: {} }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.id,
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentCharacterName: () => 'Main',
        on: (event, handler) => {
            world.handlers[event] = handler;
        },
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('./loadout-snapshot.js', () => ({ default: { getSnapshotInfoForSkill: () => null } }));

const { default: storage } = await import('../../core/storage.js');
const scrollSimulator = (await import('./scroll-simulator.js')).default;

let data;
const switchTo = async (id) => {
    world.id = id;
    await world.handlers.character_switched();
};

beforeEach(() => {
    vi.useFakeTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    const fake = createFakeDb({ scroll_simulation_char1: { __default__: ['a'] } });
    storage.db = fake.db;
    data = fake.data;
    world.id = 'char1';
    world.handlers = {};
    scrollSimulator.scrollsByLoadout = {};
    scrollSimulator.initialized = false;
    scrollSimulator.switchHandler = null;
    scrollSimulator.owner = null;
    scrollSimulator._unsaved = new Map();
});
afterEach(() => {
    vi.useRealTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    storage.db = null;
});

describe('a selection queued when the character is switched away and back', () => {
    test('is shown again and saved with the next selection', async () => {
        await scrollSimulator.initialize();
        void scrollSimulator.saveScrollsForLoadout('Combat', ['sword']);
        await vi.advanceTimersByTimeAsync(10);

        await switchTo('char2');
        await switchTo('char1');
        expect([...scrollSimulator.scrollsByLoadout.Combat]).toEqual(['sword']);

        void scrollSimulator.saveScrollsForLoadout('Fishing', ['rod']);
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);
        expect(data.get('scroll_simulation_char1')).toEqual({
            __default__: ['a'],
            Combat: ['sword'],
            Fishing: ['rod'],
        });
    });
});
