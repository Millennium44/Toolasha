/**
 * Tests for the notice log.
 *
 * The bound is the only thing standing between a feature that appends on every
 * notification and a storage key that grows for the life of the account, so it
 * is asserted from both ends: entries stop accumulating, and the ones that
 * survive are the newest.
 *
 * The other test worth its length is the load-after-append case. Notifications
 * start with the websocket and this store loads from IndexedDB, so a notice
 * arriving before the read lands is the normal case rather than a race — and a
 * load that replaced the in-memory entries would delete exactly the notices the
 * player has not seen.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ data: new Map(), character: 'char-1', dmHandlers: {}, read: null }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => store.character,
        on: (event, handler) => {
            store.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (store.dmHandlers[event] === handler) delete store.dmHandlers[event];
        },
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            const value = store.read ? await store.read(key) : store.data.get(key);
            if (value === null) return null;
            return value === undefined ? { found: false, value: null } : { found: true, value };
        },
        parseJSON: (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw),
        setJSON: async (key, value) => {
            if (store.refuseWrites) return false;
            // Cloned on the way in, as IndexedDB would: a store handing back the
            // same object the log is still mutating would hide every bug here
            store.data.set(key, JSON.parse(JSON.stringify(value)));
        },
    },
}));

const {
    appendNotice,
    readNotices,
    noticeCount,
    unreadNoticeCount,
    noticesSince,
    markNoticesSeen,
    clearNotices,
    loadNoticeLog,
    noticeLogKey,
    MAX_ENTRIES,
    MAX_TEXT_LENGTH,
    _resetNoticeLog,
} = await import('./notice-log.js');

/** One notice, with only the fields a test cares about spelled out */
function notice(overrides = {}) {
    return {
        key: 'market-undercut-1',
        category: 'market',
        subject: 'Cheese',
        text: 'Cheese sell listing undercut.',
        urgency: 'normal',
        channels: ['toast'],
        at: 1_000,
        ...overrides,
    };
}

/** Let the un-awaited persist inside `appendNotice` land */
async function settle() {
    await Promise.resolve();
    await Promise.resolve();
}

beforeEach(() => {
    store.data.clear();
    store.character = 'char-1';
    store.read = null;
    store.refuseWrites = false;
    _resetNoticeLog();
});

describe('appending', () => {
    test('a notice comes back with everything the panel draws', () => {
        const entry = appendNotice(notice());
        expect(entry).toMatchObject({
            at: 1_000,
            category: 'market',
            subject: 'Cheese',
            urgency: 'normal',
            channels: ['toast'],
        });
        expect(readNotices()).toEqual([entry]);
    });

    test('an urgency nobody recognises is normal, not critical', () => {
        expect(appendNotice(notice({ urgency: 'shouty' })).urgency).toBe('normal');
        expect(appendNotice(notice({ urgency: 'critical' })).urgency).toBe('critical');
    });

    test('a runaway message is truncated rather than stored whole', () => {
        const entry = appendNotice(notice({ text: 'x'.repeat(5_000) }));
        expect(entry.text).toHaveLength(MAX_TEXT_LENGTH);
    });

    test('the newest is first, because that is the order it is read in', () => {
        appendNotice(notice({ at: 1, subject: 'first' }));
        appendNotice(notice({ at: 2, subject: 'second' }));
        expect(readNotices().map((entry) => entry.subject)).toEqual(['second', 'first']);
    });
});

describe('the bound', () => {
    test('the log stops growing, and it is the oldest that go', () => {
        for (let index = 0; index < MAX_ENTRIES + 50; index += 1) {
            appendNotice(notice({ at: index, subject: `n${index}` }));
        }

        expect(noticeCount()).toBe(MAX_ENTRIES);
        const entries = readNotices(MAX_ENTRIES);
        expect(entries[0].subject).toBe(`n${MAX_ENTRIES + 49}`);
        expect(entries[entries.length - 1].subject).toBe('n50');
    });

    test('a log persisted over the bound is trimmed when it is read back', async () => {
        store.data.set(noticeLogKey('char-1'), {
            seenAt: 0,
            entries: Array.from({ length: MAX_ENTRIES + 25 }, (_, index) => notice({ at: index })),
        });

        await loadNoticeLog();
        expect(noticeCount()).toBe(MAX_ENTRIES);
    });
});

describe('persistence', () => {
    test('a notice whose write was refused survives a character switch and is saved later', async () => {
        await loadNoticeLog();
        store.refuseWrites = true;
        appendNotice(notice({ at: 5, subject: 'Cheese' }));
        await new Promise((resolve) => setTimeout(resolve, 0));
        store.dmHandlers.character_switching?.();
        store.character = 'char-2';
        store.refuseWrites = false;

        store.character = 'char-1';
        appendNotice(notice({ at: 6, subject: 'Milk' }));
        await new Promise((resolve) => setTimeout(resolve, 0));

        const saved = store.data.get(noticeLogKey('char-1'));
        expect(saved.entries.map((entry) => entry.subject)).toEqual(['Cheese', 'Milk']);
    });

    test('what was appended is what is read back', async () => {
        appendNotice(notice({ at: 5, subject: 'Cheese' }));
        appendNotice(notice({ at: 6, subject: 'Milk' }));
        await settle();

        expect(store.data.get(noticeLogKey('char-1')).entries).toHaveLength(2);

        _resetNoticeLog();
        await loadNoticeLog();
        expect(readNotices().map((entry) => entry.subject)).toEqual(['Milk', 'Cheese']);
    });

    test('a notice that arrived before the load survives it', async () => {
        store.data.set(noticeLogKey('char-1'), { seenAt: 0, entries: [notice({ at: 1, subject: 'saved' })] });

        // The order the live script does this in: the websocket is talking
        // before IndexedDB has answered
        appendNotice(notice({ at: 2, subject: 'live' }));
        await loadNoticeLog();

        expect(readNotices().map((entry) => entry.subject)).toEqual(['live', 'saved']);
    });

    test('the log follows the character, and does not mix two of them', async () => {
        appendNotice(notice({ at: 1, subject: 'on char-1' }));
        await settle();

        store.character = 'char-2';
        await loadNoticeLog();
        expect(noticeCount()).toBe(0);

        appendNotice(notice({ at: 2, subject: 'on char-2' }));
        await settle();
        expect(store.data.get(noticeLogKey('char-2')).entries).toHaveLength(1);
        expect(store.data.get(noticeLogKey('char-1')).entries).toHaveLength(1);
    });

    test('a store that cannot be read leaves an empty log rather than throwing', async () => {
        store.data.set(noticeLogKey('char-1'), { entries: 'not an array' });
        await expect(loadNoticeLog()).resolves.toBeUndefined();
        expect(noticeCount()).toBe(0);
    });

    test('a failed first read cannot overwrite saved history with a live notice', async () => {
        const key = noticeLogKey('char-1');
        store.data.set(key, { seenAt: 0, entries: [notice({ at: 1, subject: 'saved' })] });
        let reads = 0;
        store.read = () => {
            // tryGet uses null for an unreadable transaction, not for an absent key.
            if (++reads === 1) return null;
            return store.data.get(key);
        };

        appendNotice(notice({ at: 2, subject: 'live' }));
        await settle();
        expect(store.data.get(key).entries.map((entry) => entry.subject)).toEqual(['saved']);

        await loadNoticeLog();
        expect(readNotices().map((entry) => entry.subject)).toEqual(['live', 'saved']);
        expect(store.data.get(key).entries.map((entry) => entry.subject)).toEqual(['saved', 'live']);
    });
});

describe('what has been read', () => {
    test('everything is unread until it is marked seen', () => {
        appendNotice(notice({ at: 10 }));
        appendNotice(notice({ at: 20 }));
        expect(unreadNoticeCount()).toBe(2);

        markNoticesSeen(15);
        expect(unreadNoticeCount()).toBe(1);

        markNoticesSeen(20);
        expect(unreadNoticeCount()).toBe(0);
    });

    test('the count since a moment is what the briefing asks for', () => {
        appendNotice(notice({ at: 10 }));
        appendNotice(notice({ at: 20 }));
        appendNotice(notice({ at: 30 }));
        expect(noticesSince(15)).toBe(2);
        expect(noticesSince(0)).toBe(3);
        expect(noticesSince(30)).toBe(0);
    });

    test('a read mark survives a reload', async () => {
        appendNotice(notice({ at: 10 }));
        markNoticesSeen(10);
        await settle();

        _resetNoticeLog();
        await loadNoticeLog();
        expect(unreadNoticeCount()).toBe(0);
    });

    test('clearing empties both the log and what was written', async () => {
        appendNotice(notice({ at: 10 }));
        await clearNotices();

        expect(noticeCount()).toBe(0);
        expect(store.data.get(noticeLogKey('char-1')).entries).toEqual([]);
    });
});

describe('character_switching', () => {
    test('the departing read mark does not mark the arriving character notices as read', async () => {
        store.data.set(noticeLogKey('char-1'), { entries: [notice({ at: 400 })], seenAt: 0 });
        await loadNoticeLog();
        markNoticesSeen(1_000);
        await settle();

        store.dmHandlers.character_switching();
        store.character = 'char-2';
        store.data.set(noticeLogKey('char-2'), { entries: [notice({ at: 500 })], seenAt: 0 });
        await loadNoticeLog();

        expect(unreadNoticeCount()).toBe(1);

        store.dmHandlers.character_switching();
        store.character = 'char-1';
        await loadNoticeLog();
        expect(noticeCount()).toBe(1);
        expect(unreadNoticeCount()).toBe(0);
    });

    test('a notice arriving before the new character log loads survives under its owner', async () => {
        appendNotice(notice({ subject: 'char-1 notice' }));
        await loadNoticeLog();
        store.dmHandlers.character_switching();
        store.character = 'char-2';

        appendNotice(notice({ subject: 'char-2 notice' }));
        await loadNoticeLog();

        expect(readNotices().map((entry) => entry.subject)).toEqual(['char-2 notice']);
        expect(store.data.get(noticeLogKey('char-2')).entries[0].subject).toBe('char-2 notice');
        expect(store.data.get(noticeLogKey('char-1')).entries[0].subject).toBe('char-1 notice');
    });

    test('returning to a settled character reloads changes saved outside this log', async () => {
        await loadNoticeLog();
        store.dmHandlers.character_switching();
        store.character = 'char-2';
        await loadNoticeLog();
        store.data.set(noticeLogKey('char-1'), { entries: [notice({ subject: 'externally saved' })], seenAt: 0 });

        store.dmHandlers.character_switching();
        store.character = 'char-1';
        await loadNoticeLog();

        expect(readNotices().map((entry) => entry.subject)).toEqual(['externally saved']);
    });

    test('a departing pending read cannot refill the arriving character view', async () => {
        let finishRead;
        store.read = () => new Promise((resolve) => (finishRead = resolve));
        const loading = loadNoticeLog();
        appendNotice(notice({ at: 2, subject: 'live char-1' }));

        store.dmHandlers.character_switching();
        store.character = 'char-2';
        finishRead({ entries: [notice({ at: 1, subject: 'saved char-1' })], seenAt: 0 });
        await loading;

        expect(readNotices()).toEqual([]);
        expect(store.data.get(noticeLogKey('char-1')).entries.map((entry) => entry.subject)).toEqual([
            'saved char-1',
            'live char-1',
        ]);
    });

    test('a failed read retains unsaved notices across a switch back to their character', async () => {
        const key = noticeLogKey('char-1');
        store.data.set(key, { seenAt: 0, entries: [notice({ at: 1, subject: 'saved char-1' })] });
        let firstRead = true;
        store.read = (requestedKey) => {
            if (requestedKey === key && firstRead) {
                firstRead = false;
                throw new Error('IndexedDB temporarily unavailable');
            }
            return store.data.get(requestedKey);
        };
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        appendNotice(notice({ at: 2, subject: 'live char-1' }));
        await settle();
        store.dmHandlers.character_switching();
        store.character = 'char-2';
        await loadNoticeLog();
        expect(readNotices()).toEqual([]);

        store.dmHandlers.character_switching();
        store.character = 'char-1';
        await loadNoticeLog();
        expect(readNotices().map((entry) => entry.subject)).toEqual(['live char-1', 'saved char-1']);
        errorSpy.mockRestore();
    });

    test('rapid A to B to A switches reuse A hydration without mixing or losing notices', async () => {
        let finishRead;
        store.read = vi.fn((key) => {
            if (key === noticeLogKey('char-1')) return new Promise((resolve) => (finishRead = resolve));
            return { entries: [notice({ at: 1, subject: 'saved char-2' })], seenAt: 0 };
        });
        const firstLoad = loadNoticeLog();
        appendNotice(notice({ at: 2, subject: 'first char-1' }));

        store.dmHandlers.character_switching();
        store.character = 'char-2';
        await loadNoticeLog();
        appendNotice(notice({ at: 3, subject: 'live char-2' }));
        await settle();

        store.dmHandlers.character_switching();
        store.character = 'char-1';
        appendNotice(notice({ at: 4, subject: 'returned char-1' }));
        const returnedLoad = loadNoticeLog();
        finishRead({ entries: [notice({ at: 1, subject: 'saved char-1' })], seenAt: 0 });
        await Promise.all([firstLoad, returnedLoad]);

        expect(store.read).toHaveBeenCalledTimes(2);
        expect(readNotices().map((entry) => entry.subject)).toEqual([
            'returned char-1',
            'first char-1',
            'saved char-1',
        ]);
        expect(store.data.get(noticeLogKey('char-1')).entries).toHaveLength(3);
        expect(store.data.get(noticeLogKey('char-2')).entries.map((entry) => entry.subject)).toEqual([
            'saved char-2',
            'live char-2',
        ]);
    });

    test('clears the in-memory log immediately, before loadNoticeLog() would notice the switch', async () => {
        // loadNoticeLog() only clears entries once it actually runs — from
        // notice-log-panel.js's initialize(), on character_switched, deferred
        // well after the switch begins. The overlay's own redraw timer can
        // land in that gap and read the departing character's count under
        // the arriving character's name. This is what closes it: entries are
        // gone as soon as character_switching fires, with no loadNoticeLog()
        // call in between.
        appendNotice(notice({ at: 10 }));
        appendNotice(notice({ at: 20 }));
        await settle();
        expect(noticeCount()).toBe(2);

        store.dmHandlers.character_switching();

        expect(noticeCount()).toBe(0);
        expect(unreadNoticeCount()).toBe(0);
        expect(readNotices()).toEqual([]);
    });

    test('does not lose anything: the write queued by appendNotice already landed by then', async () => {
        // data-manager.js awaits storage.flushAll() before it ever emits
        // character_switching, so by the time this fires, appendNotice's
        // debounced persist() is not still in flight to overwrite the store
        // with a since-cleared in-memory array.
        appendNotice(notice({ at: 10 }));
        await settle();

        store.dmHandlers.character_switching();
        await settle();

        expect(store.data.get(noticeLogKey('char-1')).entries).toHaveLength(1);
    });

    test('the arriving character still gets their own log once loadNoticeLog() runs', async () => {
        appendNotice(notice({ at: 10 }));
        await settle();

        store.dmHandlers.character_switching();
        store.character = 'char-2';
        store.data.set(noticeLogKey('char-2'), { entries: [notice({ at: 30, text: 'char-2 notice' })], seenAt: 0 });

        await loadNoticeLog();

        expect(noticeCount()).toBe(1);
        expect(readNotices()[0].text).toBe('char-2 notice');
    });

    test('a write started during the gap does not save the emptied log over the departing character', async () => {
        // The clear above empties `entries` while `characterId` and
        // `loadedFor` both still name the departing character — which is
        // exactly the state `persist()` accepts a write in. Anything that
        // persists before the arriving character's loadNoticeLog() runs (a
        // notice the websocket delivers mid-switch, or the panel being opened,
        // which marks everything seen) would then write an empty array over
        // the departing character's saved log. flushAll() only covers writes
        // already in flight when the switch begins, not ones started after it.
        for (let index = 0; index < 5; index += 1) appendNotice(notice({ at: 10 + index }));
        await settle();
        expect(store.data.get(noticeLogKey('char-1')).entries).toHaveLength(5);

        store.dmHandlers.character_switching();

        // The panel being opened in the gap marks everything seen, which
        // persists. The saved log must be untouched, not emptied.
        markNoticesSeen(50);
        await settle();
        expect(store.data.get(noticeLogKey('char-1')).entries).toHaveLength(5);
        expect(readNotices()).toEqual([]);

        // A notice arriving in the gap must not replace the saved log with
        // itself either — it loads first, so the five are still underneath.
        appendNotice(notice({ at: 60, text: 'arrived mid-switch' }));
        for (let tick = 0; tick < 5; tick += 1) await settle();
        const savedAt = store.data.get(noticeLogKey('char-1')).entries.map((entry) => entry.at);
        expect(savedAt).toEqual(expect.arrayContaining([10, 11, 12, 13, 14]));
        expect(readNotices()).toEqual([]);
    });
});

test('clearing during a pending read does not resurrect the saved notices', async () => {
    // The load's read and the clear's own both wait
    const reads = [];
    store.read = () => new Promise((resolve) => reads.push(resolve));
    const loading = loadNoticeLog();

    await clearNotices();
    reads.forEach((finish) => finish({ entries: [notice({ subject: 'already cleared' })], seenAt: 0 }));
    await loading;
    await settle();

    expect(readNotices()).toEqual([]);
    expect(store.data.get(noticeLogKey('char-1')).entries).toEqual([]);
});
