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
const { initExclusions, addExclusion, clearExclusions, getExclusions } = await import('./networth-exclusions.js');

const X = { type: 'item', value: '/items/x' };
const Z = { type: 'item', value: '/items/z' };
const W = { type: 'item', value: '/items/w' };
let data;
let holds;

beforeEach(() => {
    vi.useFakeTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    const fake = createFakeDb({});
    storage.db = fake.db;
    data = fake.data;
    holds = fake.holds;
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

describe('a clear whose write is refused', () => {
    const later = (times = 1) => vi.advanceTimersByTimeAsync((storage.SAVE_DEBOUNCE_DELAY + 10) * times);

    test('that commits after its timeout leaves what another tab excluded since', async () => {
        character.id = 'L';
        data.set('networth_exclusions_L', [X, W]);
        await initExclusions();
        let release;
        holds.answer = new Promise((resolve) => (release = resolve));
        await clearExclusions();
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + storage.writeTimeoutMs + 20);
        holds.answer = null;
        release();
        await vi.advanceTimersByTimeAsync(1);
        expect(data.get('networth_exclusions_L')).toEqual([]);

        // Another tab excludes one of the same rows again, and a new one
        data.set('networth_exclusions_L', [X, Z]);
        await later(2);
        expect(data.get('networth_exclusions_L')).toEqual([X, Z]);
    });

    test('keeps a row added back before the store answered, and drops the rest', async () => {
        character.id = 'C';
        data.set('networth_exclusions_C', [X, W]);
        await initExclusions();

        holds.refuse = true;
        await clearExclusions();
        await addExclusion(X.type, X.value);
        await later();
        expect(data.get('networth_exclusions_C')).toEqual([X, W]);

        holds.refuse = false;
        await later(3);
        expect(getExclusions()).toEqual([X]);
        expect(data.get('networth_exclusions_C')).toEqual([X]);
    });

    test('leaves a second clear to answer for itself', async () => {
        character.id = 'D';
        data.set('networth_exclusions_D', [X, W]);
        await initExclusions();

        holds.refuse = true;
        await clearExclusions();
        await addExclusion(X.type, X.value);
        await clearExclusions();
        await addExclusion(Z.type, Z.value);
        await later();
        holds.refuse = false;
        await later(3);

        expect(getExclusions()).toEqual([Z]);
        expect(data.get('networth_exclusions_D')).toEqual([Z]);
    });
});
