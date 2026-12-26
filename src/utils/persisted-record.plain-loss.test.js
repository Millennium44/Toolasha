/**
 * Two ways a plain record lost an entry across a character switch, through the real Storage over a fake
 * IDBDatabase: a write that failed and was then replaced in the queue by a save made after switching back,
 * and a save still waiting its turn when the page closed.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';

const character = vi.hoisted(() => ({ id: 'A' }));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
    },
}));
vi.mock('./adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'A',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

let storage;
let createPersistedRecord;
let mergeById;
let fake;
let record;

beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A page of its own for each test: closing one is for good
    vi.resetModules();
    ({ default: storage } = await import('../core/storage.js'));
    ({ createPersistedRecord, mergeById } = await import('./persisted-record.js'));
    character.id = 'A';
    fake = createFakeDb({});
    storage.db = { ...fake.db, close() {} };
    record = createPersistedRecord({
        base: 'history',
        empty: () => [],
        merge: mergeById((e) => e.id),
        migrate: 'discard',
    });
    await record.load();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function add(id) {
    record.get().push({ id });
    record.save();
}

async function switchTo(id) {
    character.id = id;
    record.reset();
    await record.load();
}

const stored = (id = 'A') => (fake.data.get(`history_${id}`) ?? []).map((e) => e.id).sort();

describe('a plain record across a character switch', () => {
    test('a failed write is kept when the next save after switching back replaces it', async () => {
        fake.holds.refuse = true;
        add('before');
        await vi.advanceTimersByTimeAsync(3100);
        await switchTo('B');
        await switchTo('A');
        add('after');
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(stored()).toEqual(['after', 'before']);
    });

    test('the newer copy of an entry wins over the one whose write failed', async () => {
        fake.holds.refuse = true;
        record.get().push({ id: 'x', v: 1 });
        record.save();
        await vi.advanceTimersByTimeAsync(3100);
        await switchTo('B');
        await switchTo('A');
        record.get().push({ id: 'x', v: 2 });
        record.save();
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fake.data.get('history_A')).toEqual([{ id: 'x', v: 2 }]);
    });

    test('a write that failed in a flush is kept too', async () => {
        fake.holds.refuse = true;
        add('before');
        await vi.advanceTimersByTimeAsync(0);
        const flushed = storage.flushAll();
        await vi.advanceTimersByTimeAsync(10);
        await flushed;
        await switchTo('B');
        await switchTo('A');
        add('after');
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(stored()).toEqual(['after', 'before']);
    });

    test.each([
        ['succeeds', false],
        ['fails too', true],
    ])('a failed immediate write is kept when the next one %s', async (_, refuseNext) => {
        record = createPersistedRecord({
            base: 'history',
            empty: () => [],
            merge: mergeById((e) => e.id),
            migrate: 'discard',
            immediate: true,
        });
        await record.load();
        fake.holds.refuse = true;
        add('before');
        await vi.advanceTimersByTimeAsync(10);
        await switchTo('B');
        await switchTo('A');
        fake.holds.refuse = refuseNext;
        add('after');
        await vi.advanceTimersByTimeAsync(10);
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(stored()).toEqual(['after', 'before']);
    });

    test('a save waiting behind the last one is written as the page closes', async () => {
        await switchTo('B');
        add('other');
        await vi.advanceTimersByTimeAsync(0);
        await switchTo('A');
        add('waiting');
        await vi.advanceTimersByTimeAsync(10);
        const closing = storage.closeForTeardown('pagehide');
        await vi.advanceTimersByTimeAsync(10);
        await closing;
        expect(stored('B')).toEqual(['other']);
        expect(stored()).toEqual(['waiting']);
    });

    test('a failed fold over a queued replacement does not bring the replaced rows back', async () => {
        fake.data.set('history_A', [{ id: 'cleared' }]);
        const fold = (stored, value) => [...(stored ?? []), ...value];
        storage.set('history_A', [], 'settings');
        fake.holds.refuse = true;
        const write = storage.set('history_A', [{ id: 'new' }], 'settings', true, { fold, keepFailed: true });
        await vi.advanceTimersByTimeAsync(10);
        await write;
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(stored()).not.toContain('cleared');
    });
});
