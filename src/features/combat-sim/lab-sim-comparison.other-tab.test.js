/** @vitest-environment happy-dom
 *
 * The recorded runs are read once and saved on every change. A run another tab (or a sync pull) recorded since must
 * survive this tab's save, a run this tab deleted stays deleted, the window of ten still holds, a read that failed must
 * not be saved over the stored runs, and a write the store refused goes out with the next change.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const db = vi.hoisted(() => ({ values: new Map(), refuse: false, unreadable: false, holdPin: null, queued: false }));

vi.mock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_char1` }));
// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        getMany: async (keys) => {
            if (db.unreadable) throw new Error('read failed');
            return new Map(keys.map((key) => [key, db.values.has(key) ? structuredClone(db.values.get(key)) : null]));
        },
        set: async (key, value, _store, _immediate, options = {}) => {
            if (db.refuse) return false;
            if (db.refuseQueued) {
                db.refuseQueued.set(key, { value, options });
                return false;
            }
            // An older save's flush answering for this one, whose own fold has not run
            if (db.queued && options.fold) return true;
            if (db.holdPin && key.includes('aseline')) await db.holdPin;
            const stored = db.values.has(key) ? structuredClone(db.values.get(key)) : undefined;
            const next = options.fold ? options.fold(stored, value) : value;
            db.values.set(key, structuredClone(next ?? value));
            return true;
        },
    },
}));

const {
    LAB_COMPARISON_KEY,
    LAB_COMPARISON_BASELINE_KEY,
    MAX_LAB_COMPARISON_RUNS,
    LabComparisonStore,
    makeLabRunEntry,
} = await import('./lab-sim-comparison.js');

const RUNS = `${LAB_COMPARISON_KEY}_char1`;
const BASELINE = `${LAB_COMPARISON_BASELINE_KEY}_char1`;
const run = (roomLevel, timestamp) =>
    makeLabRunEntry({
        monsterHrid: '/monsters/gobo_chief',
        roomLevel,
        hours: 3,
        attempts: 10,
        encounters: 7,
        timestamp,
    });
const levels = (key = RUNS) => db.values.get(key).map((entry) => entry.settings.roomLevel);

beforeEach(() => {
    db.values = new Map();
    db.refuse = false;
    db.unreadable = false;
    db.holdPin = null;
    db.queued = false;
    db.refuseQueued = null;
});

describe('recorded runs saved while another tab saves too', () => {
    test("a run another tab recorded after this tab read the list survives this tab's run", async () => {
        db.values.set(RUNS, [run(100, 1000)]);
        const store = new LabComparisonStore();
        await store.load();
        // The other tab records a run between this tab's read and this tab's save
        db.values.set(RUNS, [...db.values.get(RUNS), run(110, 2000)]);

        await store.add(run(120, 3000));

        expect(levels()).toEqual([100, 110, 120]);
    });

    test("a run this tab deleted stays deleted, and the other tab's run stays", async () => {
        const mine = run(100, 1000);
        db.values.set(RUNS, [mine, run(105, 1500)]);
        const store = new LabComparisonStore();
        await store.load();
        db.values.set(RUNS, [...db.values.get(RUNS), run(110, 2000)]);

        await store.remove(mine.id);

        expect(levels()).toEqual([105, 110]);
    });

    test('clearing forgets the runs this tab holds but not one the other tab recorded since', async () => {
        db.values.set(RUNS, [run(100, 1000), run(105, 1500)]);
        const store = new LabComparisonStore();
        await store.load();
        db.values.set(RUNS, [...db.values.get(RUNS), run(110, 2000)]);

        await store.clear();

        expect(levels()).toEqual([110]);
    });

    test('the window of ten still holds when two tabs recorded runs, keeping the newest by time', async () => {
        const stored = Array.from({ length: MAX_LAB_COMPARISON_RUNS }, (_, i) => run(100 + i, 1000 + i));
        db.values.set(RUNS, stored);
        const store = new LabComparisonStore();
        await store.load();
        // The other tab recorded two more, newer than everything; this tab's own run is newer than the stored ones
        // but older than theirs
        db.values.set(RUNS, [...stored, run(200, 5000), run(201, 5001)]);

        await store.add(run(300, 4000));

        const kept = levels();
        expect(kept).toHaveLength(MAX_LAB_COMPARISON_RUNS);
        expect(kept.slice(-3)).toEqual([300, 200, 201]);
    });

    test('a read that failed is not saved over the stored runs', async () => {
        db.values.set(RUNS, [run(100, 1000), run(105, 1500)]);
        db.unreadable = true;
        const store = new LabComparisonStore();
        await store.load();
        db.unreadable = false;

        await store.add(run(120, 3000));

        expect(levels()).toEqual([100, 105, 120]);
    });

    test('a write the store refused goes out with the next change', async () => {
        db.values.set(RUNS, [run(100, 1000)]);
        const store = new LabComparisonStore();
        await store.load();
        db.refuse = true;
        await store.add(run(110, 2000));
        expect(levels()).toEqual([100]);

        db.refuse = false;
        await store.add(run(120, 3000));
        expect(levels()).toEqual([100, 110, 120]);
    });

    test('a baseline another tab pinned is not overwritten by a save that did not touch it', async () => {
        const [first, second] = [run(100, 1000), run(105, 1500)];
        db.values.set(RUNS, [first, second]);
        db.values.set(BASELINE, first.id);
        const store = new LabComparisonStore();
        await store.load();
        db.values.set(BASELINE, second.id);

        await store.add(run(120, 3000));

        expect(db.values.get(BASELINE)).toBe(second.id);
    });

    test('a baseline chosen while an earlier choice is still being written is saved by the next change', async () => {
        const [first, second, third] = [run(100, 1000), run(105, 1500), run(110, 1600)];
        db.values.set(RUNS, [first, second, third]);
        db.values.set(BASELINE, first.id);
        const store = new LabComparisonStore();
        await store.load();

        let release;
        db.holdPin = new Promise((resolve) => (release = resolve));
        const earlier = store.setBaseline(second.id);
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The newer choice's own save is refused while the earlier one is still out
        db.refuse = true;
        await store.setBaseline(third.id);
        db.refuse = false;
        release();
        await earlier;
        expect(db.values.get(BASELINE)).toBe(second.id);

        await store.add(run(120, 3000));
        expect(db.values.get(BASELINE)).toBe(third.id);
    });

    test('a baseline chosen while the runs write fails is queued beside it, not lost with the page', async () => {
        const [first, second] = [run(100, 1000), run(105, 1500)];
        db.values.set(RUNS, [first, second]);
        db.values.set(BASELINE, first.id);
        const store = new LabComparisonStore();
        await store.load();

        // Storage refuses the debounced runs write and keeps it queued for its next flush, as it does live
        const queue = new Map();
        db.refuseQueued = queue;
        await store.setBaseline(second.id);
        db.refuseQueued = null;
        // The next flush (a hidden tab, a closing page) lands whatever is queued
        for (const [key, { value, options }] of queue) {
            const stored = db.values.has(key) ? structuredClone(db.values.get(key)) : undefined;
            const next = options.fold ? options.fold(stored, value) : value;
            db.values.set(key, structuredClone(next ?? value));
        }

        expect(db.values.get(BASELINE)).toBe(second.id);
    });

    test('a baseline is saved even when an older save answers for the runs', async () => {
        const [first, second] = [run(100, 1000), run(105, 1500)];
        db.values.set(RUNS, [first, second]);
        db.values.set(BASELINE, first.id);
        const store = new LabComparisonStore();
        await store.load();

        db.queued = true;
        await store.setBaseline(second.id);
        expect(db.values.get(BASELINE)).toBe(second.id);
    });
});
