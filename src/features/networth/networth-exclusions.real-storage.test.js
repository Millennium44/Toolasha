/**
 * An exclusion still queued in the store's debounce when another character is read must not be forgotten when the
 * first character comes back. Runs the real core/storage.js over a fake IndexedDB.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

const character = vi.hoisted(() => ({ id: 'A' }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentCharacterName: () => 'Main',
        on: () => {},
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'A',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { default: storage } = await import('../../core/storage.js');
const { initExclusions, addExclusion, getExclusions } = await import('./networth-exclusions.js');

const X = { type: 'item', value: '/items/x' };
const Z = { type: 'item', value: '/items/z' };
let data;

beforeEach(() => {
    vi.useFakeTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    const fake = createFakeDb({});
    storage.db = fake.db;
    data = fake.data;
});
afterEach(() => {
    vi.useRealTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    storage.db = null;
});

describe('a character left while an exclusion is still queued', () => {
    test('keeps the exclusion when the character returns and adds another', async () => {
        character.id = 'A';
        await initExclusions();
        await addExclusion(X.type, X.value);

        character.id = 'B';
        await initExclusions();
        character.id = 'A';
        await initExclusions();
        expect(getExclusions()).toEqual([X]);
        await addExclusion(Z.type, Z.value);
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);

        expect(data.get('networth_exclusions_A')).toEqual([X, Z]);
    });
});
