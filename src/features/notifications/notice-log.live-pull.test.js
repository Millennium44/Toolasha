/**
 * A pull brings another device's notice log. It folds by union (an entry is the same notice when its time and key
 * match), the read mark takes the later of the two, a clear names the entries it cleared, and a save folds under what is
 * stored, so a notice recorded on either device survives the other's save.
 *
 * Worst failure: a notice recorded on one device vanishing when the other saves. Mild: a cleared notice that
 * reappears, or a panel showing the pre-pull list until the next read.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { learnServerClock, resetServerClock } from '../../core/server-clock.js';

const store = vi.hoisted(() => ({ data: new Map(), pullListeners: [], writeListeners: [] }));

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char-1', on: () => {}, off: () => {} },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        onWrite: (listener) => store.writeListeners.push(listener),
        tryGet: async (key) => {
            const value = store.data.get(key);
            return value === undefined ? { found: false, value: null } : { found: true, value };
        },
        parseJSON: (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw),
        setJSON: async (key, value, storeName, immediate, options = {}) => {
            const stored = store.data.get(key);
            const next = options.fold ? options.fold(stored, value) : value;
            store.data.set(key, JSON.parse(JSON.stringify(next)));
        },
    },
}));

vi.mock('../../utils/sync-merge-registry.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        onSyncPullApplied: (listener) => {
            store.pullListeners.push(listener);
            return () => {};
        },
    };
});

const {
    appendNotice,
    readNotices,
    loadNoticeLog,
    clearNotices,
    mergeNoticeLogs,
    noticeLogKey,
    MAX_ENTRIES,
    _resetNoticeLog,
} = await import('./notice-log.js');
const { mergeForKey, isLiveSafeKey } = await import('../../utils/sync-merge-registry.js');

const entry = (at, key = 'buff_ended') => ({
    at,
    key,
    category: 'buffs',
    subject: '',
    text: key,
    urgency: 'normal',
    channels: [],
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    store.data.clear();
    _resetNoticeLog();
});

describe('mergeNoticeLogs', () => {
    test('is registered for the log key, live-safe', () => {
        expect(mergeForKey('settings', noticeLogKey('char-1'))).toBeTruthy();
        expect(isLiveSafeKey('settings', noticeLogKey('char-1'))).toBe(true);
    });

    test('unions by time and key, dedupes the same notice, and takes the later read mark', () => {
        const merged = mergeNoticeLogs(
            { entries: [entry(10), entry(20, 'a')], seenAt: 5 },
            { entries: [entry(20, 'a'), entry(20, 'b'), entry(30)], seenAt: 9 }
        );
        expect(merged.entries.map((e) => `${e.at}${e.key}`)).toEqual(['10buff_ended', '20a', '20b', '30buff_ended']);
        expect(merged.seenAt).toBe(9);
        expect(merged.clearedAt).toBeUndefined();
    });

    test('two different notices sharing a millisecond and an event key are both kept', () => {
        const a = { ...entry(10, 'low_food'), subject: 'Apple', text: 'Apple is low' };
        const b = { ...entry(10, 'low_food'), subject: 'Bread', text: 'Bread is low' };
        expect(mergeNoticeLogs({ entries: [a], seenAt: 0 }, { entries: [b, a], seenAt: 0 }).entries).toHaveLength(2);
    });

    test('an empty or missing side is the other side, and the log is trimmed to the newest entries', () => {
        expect(mergeNoticeLogs(undefined, { entries: [entry(1)], seenAt: 3 })).toEqual({
            entries: [entry(1)],
            seenAt: 3,
        });
        expect(mergeNoticeLogs({ entries: [entry(1)], seenAt: 0 }, null).entries).toHaveLength(1);
        const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => entry(i + 1));
        const merged = mergeNoticeLogs({ entries: many.slice(0, 100) }, { entries: many.slice(50) });
        expect(merged.entries).toHaveLength(MAX_ENTRIES);
        expect(merged.entries.at(-1).at).toBe(MAX_ENTRIES + 5);
    });

    test('a clear drops the notices it named from either side, and keeps every other', () => {
        const cleared = entry(50, 'gone');
        const merged = mergeNoticeLogs(
            { entries: [], seenAt: 50, clearedIds: [JSON.stringify([50, 'gone', '', 'gone'])] },
            { entries: [entry(40), cleared, entry(60)], seenAt: 10 }
        );
        expect(merged.entries.map((e) => e.at)).toEqual([40, 60]);
        expect(merged.clearedIds).toHaveLength(1);
    });

    test('a full list settles with a device still on 3.105.0', () => {
        // 3.105.0's own cut, copied from its mergeNoticeLogs
        const released = (local, incoming) => ({
            ...mergeNoticeLogs({ ...local, clearedIds: [] }, { ...incoming, clearedIds: [] }),
            clearedIds: [...new Set([...local.clearedIds, ...incoming.clearedIds])].slice(-MAX_ENTRIES),
        });
        const names = (from, count) =>
            Array.from({ length: count }, (_, i) => JSON.stringify([from + i, 'buff_ended', '', '']));
        // Both hold the same full list, then each clears once more: the released build notices older than the list's
        const shared = names(1000, MAX_ENTRIES);
        const cleared = (ids) => ({
            entries: [],
            seenAt: 0,
            clearedIds: [...new Set([...shared, ...ids])].slice(-MAX_ENTRIES),
        });
        let ours = cleared(names(5000, 3));
        let theirs = cleared(names(1, 3));
        let gist = cleared([]);
        let lastUpload = 0;
        const asSet = (log) => JSON.stringify([...log.clearedIds].sort());
        for (let round = 1; round <= 10; round += 1) {
            for (const device of ['ours', 'theirs']) {
                const merge = device === 'ours' ? mergeNoticeLogs : released;
                const next = merge(device === 'ours' ? ours : theirs, gist);
                if (device === 'ours') ours = next;
                else theirs = next;
                if (asSet(next) === asSet(gist)) continue;
                gist = next;
                lastUpload = round;
            }
        }
        expect(lastUpload).toBeLessThanOrEqual(3);
        expect(asSet(ours)).toBe(asSet(theirs));
    });

    test('a clear made on a device whose clock runs a day ahead drops nothing it did not name', () => {
        const day = 24 * 60 * 60 * 1000;
        // The skewed device clears while its clock says tomorrow; a peer's real notices at ordinary times follow
        const clearer = { entries: [], seenAt: 1000 + day, clearedIds: [JSON.stringify([900, 'old', '', 'old'])] };
        const peer = { entries: [entry(900, 'old'), entry(1500, 'later'), entry(1000 + day - 5, 'recent')], seenAt: 0 };
        expect(
            mergeNoticeLogs(clearer, peer)
                .entries.map((e) => e.key)
                .sort()
        ).toEqual(['later', 'recent']);
    });
});

describe('a save folds under what a pull wrote', () => {
    test('the other device’s notices survive this device’s save, and this device’s unsaved ones are kept', async () => {
        await loadNoticeLog();
        appendNotice({ key: 'mine_1', category: 'buffs', subject: '', text: 'mine_1', urgency: 'normal', at: 100 });
        await flush();

        // A pull wrote the other device's merge of the key, with notices this device has not read
        store.data.set(noticeLogKey('char-1'), {
            entries: [entry(100, 'mine_1'), entry(150, 'theirs')],
            seenAt: 120,
        });

        appendNotice({ key: 'mine_2', category: 'buffs', subject: '', text: 'mine_2', urgency: 'normal', at: 200 });
        await flush();

        const written = store.data.get(noticeLogKey('char-1'));
        expect(written.entries.map((e) => e.key)).toEqual(['mine_1', 'theirs', 'mine_2']);
        expect(written.seenAt).toBe(120);
    });

    test('the pull listener reads the pulled log into memory without a reload', async () => {
        await loadNoticeLog();
        appendNotice({ key: 'mine_1', category: 'buffs', subject: '', text: 'mine_1', urgency: 'normal', at: 100 });
        await flush();
        store.data.set(noticeLogKey('char-1'), { entries: [entry(100, 'mine_1'), entry(150, 'theirs')], seenAt: 0 });

        expect(store.pullListeners.length).toBeGreaterThan(0);
        for (const listener of store.pullListeners) await listener({ settings: [noticeLogKey('char-1')] }, {});

        expect(
            readNotices()
                .map((e) => e.key)
                .sort()
        ).toEqual(['mine_1', 'theirs']);
    });

    test('a pull for another key does nothing', async () => {
        await loadNoticeLog();
        for (const listener of store.pullListeners) await listener({ settings: ['somethingElse'] }, {});
        expect(readNotices()).toEqual([]);
    });

    test('a clear is not undone by the fold in its own write', async () => {
        await loadNoticeLog();
        appendNotice({
            key: 'old',
            category: 'buffs',
            subject: '',
            text: 'x',
            urgency: 'normal',
            at: Date.now() - 5000,
        });
        await flush();
        // A notice only the stored copy holds (pulled, not yet read here) is cleared too
        store.data.set(noticeLogKey('char-1'), {
            entries: [{ ...entry(5, 'stored'), text: 'stored' }],
            seenAt: 0,
        });
        await clearNotices();
        expect(store.data.get(noticeLogKey('char-1')).entries).toEqual([]);

        // a notice after the clear is kept
        appendNotice({ key: 'new', category: 'buffs', subject: '', text: 'y', urgency: 'normal', at: Date.now() + 10 });
        await flush();
        expect(store.data.get(noticeLogKey('char-1')).entries.map((e) => e.key)).toEqual(['new']);
    });
});

describe('clears that outlast the list of cleared notices', () => {
    beforeEach(() => learnServerClock(Date.now()));
    afterEach(() => resetServerClock());

    test('a clear made before the server clock is known leaves names only, no mark', async () => {
        resetServerClock();
        await loadNoticeLog();
        appendNotice({ key: 'a', category: 'buffs', subject: '', text: 'a', urgency: 'normal', at: 10 });
        await clearNotices();

        expect(store.data.get(noticeLogKey('char-1')).clearedUpTo).toBeUndefined();
    });
    const many = (from) => Array.from({ length: MAX_ENTRIES }, (_, i) => entry(from + i, `k${from + i}`));
    const fill = (list) => {
        for (const one of list) appendNotice({ ...one, at: one.at });
    };

    test('a copy from before two large clears brings nothing back', async () => {
        await loadNoticeLog();
        fill(many(1000));
        await flush();
        const stale = JSON.parse(JSON.stringify(store.data.get(noticeLogKey('char-1'))));
        await clearNotices();
        fill(many(5000));
        await clearNotices();

        const merged = mergeNoticeLogs(store.data.get(noticeLogKey('char-1')), stale);

        expect(merged.entries).toEqual([]);
    });

    test('a notice newer than the clear survives it, and the mark survives a merge with an older record', () => {
        const merged = mergeNoticeLogs(
            { entries: [], seenAt: 0, clearedUpTo: 100 },
            {
                entries: [{ ...entry(50, 'old'), st: 100 }, { ...entry(150, 'new'), st: 150 }, entry(20, 'untimed')],
                seenAt: 0,
            }
        );

        // A notice without server time is judged by name only: its device's clock may run slow
        expect(merged.entries.map((e) => e.key)).toEqual(['untimed', 'new']);
        expect(merged.clearedUpTo).toBe(100);
    });

    test('a clear in another tab empties this one', async () => {
        await loadNoticeLog();
        appendNotice({ key: 'a', category: 'buffs', subject: '', text: 'a', urgency: 'normal', at: 10 });
        await flush();
        const key = noticeLogKey('char-1');
        // What the other tab's clear left in storage
        store.data.set(key, { entries: [], seenAt: 20, clearedUpTo: 11 });

        for (const listener of store.writeListeners) listener({ storeName: 'settings', keys: [key], origin: 'remote' });
        await flush();

        expect(readNotices()).toEqual([]);
    });
});
