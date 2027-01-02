/**
 * The chart's delete button against another device that still holds the point.
 *
 * The first and the last point of the series used to leave no deletion behind (the store takes an entry going
 * from either end for its window sliding), so the next pull brought them back.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char-1', on: () => {}, off: () => {} },
}));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));

const { default: storage } = await import('../../core/storage.js');
const { default: networthHistory, seriesStore } = await import('./networth-history.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');

const STORE = 'networthHistory';
const HOUR = 3_600_000;
// Mid-month, so the four points share one month's chunk. In the first hours of a month the last one is alone in its
// chunk, and a chunk left empty is removed at once rather than with the debounced saves (`_removeChunk`)
const NOW = Date.UTC(2026, 11, 15, 12);
vi.useFakeTimers({ toFake: ['Date'], now: NOW });
const marker = {
    changes: [{ id: 'networth_includeLabyrinthTokens', from: false, to: true }],
    step: 50,
    stepCounted: 50,
    unseparated: [],
    raw: 50,
};
const points = () => [4, 3, 2, 1].map((ago) => ({ t: NOW - ago * HOUR, total: 1000 - ago }));

let data;

const open = async () => {
    seriesStore.forget();
    networthHistory.characterId = 'char-1';
    networthHistory.history = await seriesStore.load('char-1');
};
/** Land a save the debounce is holding, without waiting the debounce out */
const landed = async (saving) => {
    let done = false;
    saving.then(() => (done = true));
    for (let turn = 0; turn < 50 && !done; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await storage.flushAll();
    }
    await saving;
};
/** A pull of `gist`, through the merges sync itself uses */
const pull = (gist) => {
    for (const [key, incoming] of gist) {
        const held = data.get(key);
        const next = held === undefined ? incoming : mergeForKey(STORE, key).mergeForPull(held, incoming);
        data.set(key, structuredClone(next));
    }
};

beforeEach(async () => {
    const fake = createFakeDb({});
    data = fake.data;
    storage.db = fake.db;
    storage.available = true;
    storage.ready = Promise.resolve(true);
    storage.cleanupPendingWrites();
    seriesStore.forget();
});

describe('a deleted net worth point stays deleted when the gist still holds it', () => {
    test.each([
        ['the first', 0],
        ['one in the middle', 1],
        ['the last', 3],
    ])('%s point', async (_which, index) => {
        const all = points();
        await landed(seriesStore.save('char-1', all));
        const gist = structuredClone([...data]);
        await open();

        await landed(networthHistory.deleteSnapshot(all[index].t));
        pull(gist);
        await open();

        expect(networthHistory.history.map((p) => p.t)).toEqual(
            all.filter((_point, at) => at !== index).map((p) => p.t)
        );
    });

    test('the first point, with its marker carried to the next one, leaves one copy of that next point', async () => {
        const all = points();
        all[0].marker = marker;
        await landed(seriesStore.save('char-1', all));
        const gist = structuredClone([...data]);
        await open();

        await landed(networthHistory.deleteSnapshot(all[0].t));
        pull(gist);
        await open();

        expect(networthHistory.history.map((p) => p.t)).toEqual(all.slice(1).map((p) => p.t));
        expect(networthHistory.history[0].marker.step).toBe(50);
    });
});

describe('a marked last point deleted as the page closes', () => {
    const ID = 'networth_includeLabyrinthTokens';
    /** The marker the next reading would put on its point, on the value the setting still has */
    const nextMarker = () =>
        networthHistory._markerFor(
            { t: NOW, total: 1050 },
            { valuation: { [ID]: true }, currentAssets: {}, breakdown: {} }
        );

    test('the point that survives the close keeps the next reading from marking the change again', async () => {
        const fake = createFakeDb({});
        storage.db = fake.db;
        const all = points();
        all[3].marker = marker;
        await landed(seriesStore.save('char-1', all));
        await open();
        networthHistory.markerState = { t: all[3].t, settings: { [ID]: true } };

        networthHistory.deleteSnapshot(all[3].t);
        await new Promise((resolve) => setTimeout(resolve, 10));
        fake.holds.closed = true;
        storage.closeForTeardown();
        await new Promise((resolve) => setTimeout(resolve, 10));
        fake.holds.closed = false;
        storage.cleanupPendingWrites();
        storage.db = fake.db;
        storage.available = true;
        storage._closingForTeardown = false;
        await open();
        networthHistory.markerState = await networthHistory._loadMarkerState('char-1');

        // The close landed the rolled-back settings and dropped the deletion
        expect(networthHistory.markerState.settings[ID]).toBe(false);
        expect(networthHistory.history).toHaveLength(4);
        expect(nextMarker()).toBe(null);

        // The same reading with the marked point gone does mark it, so it is the point that holds it back
        networthHistory.history = networthHistory.history.slice(0, 3);
        networthHistory.markerState = await networthHistory._loadMarkerState('char-1');
        expect(nextMarker()?.changes.map((change) => change.id)).toEqual([ID]);
    });
});
