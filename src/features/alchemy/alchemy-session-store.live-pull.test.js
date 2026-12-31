/**
 * A sync pull lands under a running alchemy page. The three trackers (coinify, transmute, decompose) share one
 * store factory, which is live-safe: the keys a pull writes are not latched, the store re-reads them, and the
 * next save keeps both what this device recorded and what the pull brought.
 *
 * Worst failure pinned: a pulled session dropped by this device's next save, or this device's unsaved session
 * dropped by the fold.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    const storageMock = {
        store,
        get: vi.fn(async (key, storeName, fallback) => (store.has(key) ? store.get(key) : fallback)),
        FOLD_DELETE: Symbol('fold-delete'),
        set: vi.fn(async (key, value, storeName, immediate, options) => {
            const fold = options?.fold;
            const next = fold ? (fold(store.get(key), value) ?? value) : value;
            if (next === storageMock.FOLD_DELETE) store.delete(key);
            else store.set(key, next);
            return true;
        }),
        // One transaction over several keys, as the real one: nothing lands between its read and its write
        updateMany: async (_storeName, keys, mutate) => {
            const read = (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined);
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, read(key)])));
            for (const [key, value] of Object.entries(entries || {})) store.set(key, structuredClone(value));
            return { written: Object.keys(entries || {}) };
        },
        getMany: vi.fn(async (keys) => new Map(keys.map((key) => [key, store.has(key) ? store.get(key) : null]))),
        delete: vi.fn(async (key) => {
            store.delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async () => [...store.keys()]),
        tryGetAllKeys: vi.fn(async () => [...store.keys()]),
        putAll: vi.fn(async (storeName, entries) => {
            for (const [key, value] of Object.entries(entries)) store.set(key, value);
            return Object.keys(entries).length;
        }),
        isQuotaExceeded: vi.fn(() => false),
    };
    return storageMock;
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));

const { createAlchemySessionStore } = await import('./alchemy-session-store.js');
const { isLiveSafeKey, announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

const AUG_4 = Date.UTC(2026, 7, 4, 9);
const AUG_5 = Date.UTC(2026, 7, 5, 9);
const AUG_6 = Date.UTC(2026, 7, 6, 9);
const session = (startTime, attempts = 1) => ({
    id: `transmute_${startTime}`,
    startTime,
    totalAttempts: attempts,
    results: {},
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe.each([
    ['coinifySessions', 'CoinifyHistoryTracker'],
    ['transmuteSessions', 'TransmuteHistoryTracker'],
    ['decomposeSessions', 'DecomposeHistoryTracker'],
])('%s store takes a pull under the running page', (base, label) => {
    let mine;
    let theirs;

    beforeEach(() => {
        storageMock.store.clear();
        mine = createAlchemySessionStore(base, label);
        theirs = createAlchemySessionStore(base, label);
    });

    test('its keys are not latched by a pull', () => {
        expect(isLiveSafeKey('alchemyHistory', `${base}Rec_char-1_2026-08-04`)).toBe(true);
        expect(isLiveSafeKey('alchemyHistory', `${base}RecTomb_char-1`)).toBe(true);
    });

    test('a pulled session, a further-along copy of a held one, and an unsaved one all survive the next save', async () => {
        const held = await mine.load('char-1');
        expect(held).toEqual([]);
        await mine.save('char-1', [session(AUG_4, 2)]);
        const owner = [...(await mine.load('char-1'))];

        // The other device's push, as a pull writes it to disk: a later session, and the held one run further
        const other = await theirs.load('char-1');
        await theirs.save('char-1', [...other.filter((s) => s.startTime !== AUG_4), session(AUG_4, 9), session(AUG_5)]);

        // The sync announces the keys it wrote; the store re-reads them and tells its owner
        const heard = [];
        // An owner that keeps its own list folds what it is told into it, as the recorders do
        mine.onRefreshed((charId, fresh) => {
            heard.push(...fresh);
            for (const entry of fresh) {
                const at = owner.findIndex((held) => held.id === entry.id);
                if (at === -1) owner.push(entry);
                else owner[at] = entry;
            }
        });
        announceSyncPullApplied({
            alchemyHistory: [`${base}Rec_char-1_2026-08-04`, `${base}Rec_char-1_2026-08-05`],
        });
        await settle();
        expect(heard.map((s) => s.startTime).sort()).toEqual([AUG_4, AUG_5]);
        // This device recorded a session of its own meanwhile, still unsaved, and hands its list whole
        await mine.save('char-1', [...owner, session(AUG_6)]);

        const reader = createAlchemySessionStore(base, label);
        const stored = await reader.load('char-1');
        expect(stored.map((s) => [s.startTime, s.totalAttempts])).toEqual([
            [AUG_4, 9],
            [AUG_5, 1],
            [AUG_6, 1],
        ]);
    });

    test('a reader that loads after the pull is handed the pulled sessions, and saving that list keeps them', async () => {
        await mine.load('char-1');
        await mine.save('char-1', [session(AUG_4, 2)]);
        await theirs.load('char-1');
        await theirs.save('char-1', [session(AUG_4, 9), session(AUG_5)]);
        announceSyncPullApplied({ alchemyHistory: [`${base}Rec_char-1_2026-08-05`, `${base}Rec_char-1_2026-08-04`] });
        await settle();

        const now = await mine.load('char-1');
        expect(now.map((s) => [s.startTime, s.totalAttempts])).toEqual([
            [AUG_4, 9],
            [AUG_5, 1],
        ]);
        await mine.save('char-1', [...now, session(AUG_6)]);
        const stored = await createAlchemySessionStore(base, label).load('char-1');
        expect(stored.map((s) => s.startTime)).toEqual([AUG_4, AUG_5, AUG_6]);
    });

    test('a change listener hears a save and a pull of its own records, until it unsubscribes', async () => {
        await mine.load('char-1');
        const heard = vi.fn();
        const stop = mine.onChanged(heard);
        await mine.save('char-1', [session(AUG_4)]);
        await settle();
        announceSyncPullApplied({ alchemyHistory: [`${base}Rec_char-1_2026-08-05`] });
        announceSyncPullApplied({ alchemyHistory: ['otherRec_char-1_2026-08-05'] });
        expect(heard).toHaveBeenCalledTimes(2);

        stop();
        await mine.save('char-1', [session(AUG_4, 2)]);
        announceSyncPullApplied({ alchemyHistory: [`${base}Rec_char-1_2026-08-05`] });
        await settle();
        expect(heard).toHaveBeenCalledTimes(2);
    });

    test('a pull that brings nothing new announces nothing', async () => {
        await mine.load('char-1');
        await mine.save('char-1', [session(AUG_4)]);
        const heard = vi.fn();
        mine.onRefreshed(heard);
        announceSyncPullApplied({ alchemyHistory: [`${base}Rec_char-1_2026-08-04`] });
        await settle();
        expect(heard).not.toHaveBeenCalled();
    });

    test('a store made to read once is let go of, and no longer hears pulls', async () => {
        const once = createAlchemySessionStore(base, label);
        await once.load('char-1');
        const heard = vi.fn();
        once.onRefreshed(heard);
        once.dispose();
        await theirs.load('char-1');
        await theirs.save('char-1', [session(AUG_5)]);
        announceSyncPullApplied({ alchemyHistory: [`${base}Rec_char-1_2026-08-05`] });
        await settle();
        expect(heard).not.toHaveBeenCalled();
    });
});
