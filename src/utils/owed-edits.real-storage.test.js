/**
 * When an owed edit stops being owed, for every way a write can end. Runs the real core/storage.js over a fake
 * IndexedDB, because the storage answers that mislead ("failed" for a write that lands later) are its own.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';

vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'A', getCurrentCharacterName: () => 'Main', on: () => {} },
}));

const { default: storage } = await import('../core/storage.js');
const { createOwedEdits, foldWantedList } = await import('./owed-edits.js');
const { setClassOverride, classOverrideFor, _resetClassOverrides, loadClassOverrides } =
    await import('./class-override.js');

const KEY = 'list';
let data;
let holds;
let owed;

/** A feature's save: note the edit, take what is owed, write it */
const edit = (id, wanted, { immediate = false } = {}) => {
    owed.note(id, wanted);
    const whole = [id];
    const save = owed.take({ shape: 'array', whole, apply: foldWantedList });
    return storage.set(KEY, whole, 'settings', immediate, { fold: save.fold, onLanded: save.onLanded });
};
const settle = () => vi.advanceTimersByTimeAsync(5);
const debounce = () => vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);
/** Hold back a commit's report; the returned function lets it through */
const holdAnswers = () => {
    let release;
    holds.answer = new Promise((resolve) => {
        release = () => {
            holds.answer = null;
            resolve();
        };
    });
    return release;
};

const resetStorage = () => {
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    storage._flushFailures.clear();
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetStorage();
    const fake = createFakeDb({ [KEY]: ['x'] });
    storage.db = fake.db;
    data = fake.data;
    holds = fake.holds;
    owed = createOwedEdits();
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetStorage();
    storage.db = null;
});

describe('an edit that landed is not written over another tab', () => {
    test('a refused write landed later by a flush', async () => {
        holds.refuse = true;
        const answer = edit('a', true);
        await debounce();
        expect(await answer).toBe(false);
        expect(owed.has('a')).toBe(true);

        holds.refuse = false;
        await storage.flushAll();
        expect(data.get(KEY)).toEqual(['x', 'a']);
        expect(owed.size).toBe(0);

        // Another tab takes it out again; this tab then edits something else
        data.set(KEY, ['x']);
        edit('b', true);
        await debounce();
        expect(data.get(KEY)).toEqual(['x', 'b']);
    });

    test('a removal the same way round: what another tab added back stays', async () => {
        holds.refuse = true;
        edit('x', false);
        await debounce();
        holds.refuse = false;
        await storage.flushAll();
        expect(data.get(KEY)).toEqual([]);

        data.set(KEY, ['x']);
        edit('b', true);
        await debounce();
        expect(data.get(KEY)).toEqual(['x', 'b']);
    });

    test('an immediate write that commits after its timeout', async () => {
        const release = holdAnswers();
        const answer = edit('a', true, { immediate: true });
        await vi.advanceTimersByTimeAsync(storage.writeTimeoutMs + 10);
        expect(await answer).toBe(false);
        expect(owed.has('a')).toBe(true);
        release();
        await settle();
        expect(owed.size).toBe(0);
    });

    test('a save taken before the late commit folds after it, and leaves that edit out', async () => {
        const release = holdAnswers();
        edit('a', true, { immediate: true });
        await vi.advanceTimersByTimeAsync(storage.writeTimeoutMs + 10);
        edit('b', true);
        release();
        await settle();
        data.set(KEY, ['x']);
        await debounce();
        expect(data.get(KEY)).toEqual(['x', 'b']);
    });

    test('a queued write an update took over', async () => {
        edit('a', true);
        await storage.update(KEY, (held) => [...held, 'u'], 'settings');
        expect(data.get(KEY)).toEqual(['x', 'a', 'u']);
        expect(owed.size).toBe(0);
    });

    test('a plain queued value the edit was folded into', async () => {
        storage.set(KEY, ['reset'], 'settings');
        edit('a', true);
        expect(owed.has('a')).toBe(true);
        await debounce();
        expect(data.get(KEY)).toEqual(['reset', 'a']);
        expect(owed.size).toBe(0);
    });
});

describe('a write that commits after its timeout is not written a second time', () => {
    const late = async (start) => {
        const release = holdAnswers();
        const answer = start();
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + storage.writeTimeoutMs + 20);
        release();
        await settle();
        return answer;
    };

    test('a plain value: the queued copy goes, and another tab is left alone', async () => {
        expect(await late(() => storage.set(KEY, ['mine'], 'settings'))).toBe(false);
        expect(storage.pendingWrites.size).toBe(0);
        data.set(KEY, ['theirs']);
        await storage.flushAll();
        expect(data.get(KEY)).toEqual(['theirs']);
    });

    test('a flushed value the same way', async () => {
        storage.set(KEY, ['mine'], 'settings');
        const release = holdAnswers();
        const flushing = storage.flushAll();
        await vi.advanceTimersByTimeAsync(storage.writeTimeoutMs + 10);
        await flushing;
        expect(storage.pendingWrites.size).toBe(1);
        release();
        await settle();
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('a newer value queued meanwhile is kept', async () => {
        const release = holdAnswers();
        storage.set(KEY, ['old'], 'settings');
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + storage.writeTimeoutMs + 20);
        storage.set(KEY, ['new'], 'settings');
        release();
        await settle();
        expect(data.get(KEY)).toEqual(['old']);
        await debounce();
        expect(data.get(KEY)).toEqual(['new']);
    });

    test('an edit made over the queued copy folds into what is stored by then', async () => {
        const release = holdAnswers();
        storage.set(KEY, ['reset'], 'settings');
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + storage.writeTimeoutMs + 20);
        edit('a', true);
        release();
        await settle();
        data.set(KEY, ['reset', 'theirs']);
        await debounce();
        expect(data.get(KEY)).toEqual(['reset', 'theirs', 'a']);
    });

    test('an edit made over a queued copy that never commits folds into that copy', async () => {
        holds.refuse = true;
        storage.set(KEY, ['reset'], 'settings');
        await debounce();
        edit('a', true);
        edit('b', true);
        holds.refuse = false;
        await debounce();
        expect(data.get(KEY)).toEqual(['reset', 'a', 'b']);
    });

    test('an immediate edit over a queued copy that never commits folds into that copy', async () => {
        holds.refuse = true;
        storage.set(KEY, ['reset'], 'settings');
        await debounce();
        holds.refuse = false;
        await Promise.all([edit('a', true, { immediate: true }), settle()]);
        expect(data.get(KEY)).toEqual(['reset', 'a']);
    });

    test('a queued write an update took over, when the update commits late', async () => {
        edit('a', true);
        const release = holdAnswers();
        const updating = storage.update(KEY, (held) => [...held, 'u'], 'settings');
        await vi.advanceTimersByTimeAsync(storage.writeTimeoutMs + 10);
        expect(await updating).toBeNull();
        expect(storage.pendingWrites.size).toBe(1);
        release();
        await settle();
        expect(storage.pendingWrites.size).toBe(0);
        expect(owed.size).toBe(0);
        data.set(KEY, ['theirs']);
        await debounce();
        expect(data.get(KEY)).toEqual(['theirs']);
    });
});

describe('an edit whose write never committed stays owed', () => {
    test('its fold ran and the transaction was aborted', async () => {
        holds.refuse = true;
        edit('a', true, { immediate: true });
        await settle();
        expect(owed.has('a')).toBe(true);

        holds.refuse = false;
        edit('b', true, { immediate: true });
        await settle();
        expect(data.get(KEY)).toEqual(['x', 'a', 'b']);
        expect(owed.size).toBe(0);
    });

    test('a plain write of several keys replaced it after a refused try', async () => {
        holds.refuse = true;
        edit('a', true);
        await debounce();
        holds.refuse = false;
        await storage.setMany({ [KEY]: ['other'] }, 'settings');
        expect(owed.has('a')).toBe(true);
        edit('b', true);
        await debounce();
        expect(data.get(KEY)).toEqual(['other', 'a', 'b']);
    });

    test('a refused update puts the queued write back, and its later landing still counts', async () => {
        edit('a', true);
        holds.refuse = true;
        expect(await storage.update(KEY, (held) => [...held, 'u'], 'settings')).toBeNull();
        expect(owed.has('a')).toBe(true);
        holds.refuse = false;
        await debounce();
        expect(data.get(KEY)).toEqual(['x', 'a']);
        expect(owed.size).toBe(0);
    });

    test('a value set while a failing update ran is not replaced by the one the update took over', async () => {
        storage.set(KEY, ['old'], 'settings');
        holds.refuse = true;
        const updating = storage.update(KEY, (held) => [...held, 'u'], 'settings');
        storage.set(KEY, ['new'], 'settings');
        expect(await updating).toBeNull();
        holds.refuse = false;
        await debounce();
        expect(data.get(KEY)).toEqual(['new']);
    });

    test('an edit made while a failing update ran folds over the value the update took over', async () => {
        storage.set(KEY, ['reset'], 'settings');
        holds.refuse = true;
        const updating = storage.update(KEY, (held) => [...held, 'u'], 'settings');
        edit('a', true);
        expect(await updating).toBeNull();
        holds.refuse = false;
        await debounce();
        expect(data.get(KEY)).toEqual(['reset', 'a']);
        expect(owed.size).toBe(0);
    });

    test('the key was deleted while the write waited', async () => {
        edit('a', true);
        await storage.delete(KEY, 'settings');
        expect(owed.has('a')).toBe(true);
    });

    test('a newer edit to the same row outlives the older one landing', async () => {
        const release = holdAnswers();
        edit('a', true, { immediate: true });
        await settle();
        owed.note('a', false);
        release();
        await settle();
        expect(owed.get('a')).toBe(false);
    });
});

describe('a listener that throws', () => {
    test('does not fail the write', async () => {
        const answer = storage.set(KEY, ['y'], 'settings', true, {
            onLanded: () => {
                throw new Error('listener');
            },
        });
        await settle();
        expect(await answer).toBe(true);
        expect(data.get(KEY)).toEqual(['y']);
    });
});

describe("class overrides, shared by every character's tab", () => {
    test("a choice that saved late is not written over the one another character's tab made since", async () => {
        _resetClassOverrides();
        loadClassOverrides();
        await settle();
        const release = holdAnswers();
        setClassOverride('Abe', 'tank');
        await vi.advanceTimersByTimeAsync(storage.writeTimeoutMs + 10);
        release();
        await settle();
        expect(classOverrideFor('Abe')).toBe('tank');

        const stored = data.get('playerClassOverrides');
        data.set('playerClassOverrides', { ...stored, abe: { value: 'healer', at: Date.now() } });
        setClassOverride('Bea', 'tank');
        await settle();
        expect(data.get('playerClassOverrides').abe.value).toBe('healer');
        expect(data.get('playerClassOverrides').bea.value).toBe('tank');
    });
});
