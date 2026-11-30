/** @vitest-environment happy-dom */

/**
 * What a socket line costs the recorder (#1151): the re-sort after each line, the retry while a read keeps
 * failing, and the module-level memos a reset has to leave empty.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const dm = vi.hoisted(() => ({ id: '101' }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => dm.id, getBlockedCharacterMap: () => ({}) },
}));

const store = vi.hoisted(() => ({ fail: false, reads: 0, stored: {} }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => store.stored[key] ?? fallback,
        tryGetMany: async function (keys) {
            store.reads += 1;
            if (store.fail) return null;
            return new Map(keys.map((key) => [key, { found: false, value: null }]));
        },
        tryGet: async () => (store.fail ? null : { found: false, value: null }),
        set: async () => true,
        update: async () => ({ written: true, value: {} }),
        isQuotaExceeded: () => false,
        onBeforeTeardown: () => () => {},
    },
}));
vi.mock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_${dm.id}` }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: vi.fn(),
    fillProfileCommand: vi.fn(),
    findChatInput: vi.fn(() => null),
    getGameCore: vi.fn(() => null),
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));

const clearSpy = vi.hoisted(() => ({ calls: 0 }));
vi.mock('./chat-wire-line.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        clearWireLineMemo: () => {
            clearSpy.calls += 1;
            original.clearWireLineMemo();
        },
    };
});

import chatHistoryPersistence, { orderByStamp } from './chat-history-persistence.js';
import { wireEntryFrom, wireLineFrom } from './chat-wire-line.js';

const CHAN = '/chat_channel_types/trade';
const TAB = `tab2:ch:${CHAN}`;

// `setImmediate`, not a zero timeout: on Windows each timeout waits for the next ~15 ms clock tick.
const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => globalThis.setImmediate(resolve));
};

const BASE_TIME = Date.parse('2026-11-28T13:00:00Z');
/** One socket message `seconds` after the base time. */
const msg = (id, seconds, extra = {}) => ({
    id,
    chan: CHAN,
    t: new Date(BASE_TIME + seconds * 1000).toISOString(),
    cId: 500 + Number(id),
    sName: 'Seller',
    m: `line ${id}`,
    ...extra,
});
const lineOf = (message) => wireLineFrom(wireEntryFrom(message, CHAN));

/** The stamp the game draws, `[M/D h:mm:ss AM] `, in local time, for a rendered line. */
function markup(date, text, sender = 'Seller') {
    const pad = (n) => String(n).padStart(2, '0');
    const hours = date.getHours();
    const period = hours < 12 ? 'AM' : 'PM';
    const h12 = hours % 12 === 0 ? 12 : hours % 12;
    const stamp = `[${date.getMonth() + 1}/${date.getDate()} ${h12}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${period}] `;
    return (
        '<div class="ChatMessage_chatMessage__xyz">' +
        `<span class="ChatMessage_timestamp__q1">${stamp}</span>` +
        '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
        '<div class="CharacterName_characterName__2FqyZ">' +
        `<div class="CharacterName_name__1amXp"><span>${sender}</span></div></div></span>` +
        `<span>: ${text}</span></div>`
    );
}

describe('recording a socket line', () => {
    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
        store.fail = false;
        store.reads = 0;
        chatHistoryPersistence.reset();
        chatHistoryPersistence.enable(() => 150);
        await chatHistoryPersistence.load();
    });

    afterEach(() => {
        chatHistoryPersistence.reset();
        vi.useRealTimers();
    });

    /**
     * Record `messages` and check the tab comes out as a full re-sort of what it held plus what was appended.
     * @param {Array<Object>} messages
     */
    function recordAndCompare(messages) {
        const before = [...(chatHistoryPersistence.tabs[TAB] || [])];
        chatHistoryPersistence.recordWire(CHAN, messages);
        const after = chatHistoryPersistence.tabs[TAB];
        const added = messages.map(lineOf).filter((line) => !before.includes(line));
        expect(after).toEqual(orderByStamp([...before, ...added]));
        // Whatever path took it, the list is in send order
        expect(orderByStamp(after)).toBe(after);
    }

    test('lines at or after the last one, equal stamps included, keep the order a full sort gives', () => {
        recordAndCompare([msg(1, 0), msg(2, 5)]);
        recordAndCompare([msg(3, 5)]);
        recordAndCompare([msg(4, 5), msg(5, 5), msg(6, 9)]);
        recordAndCompare([msg(7, 60)]);
        expect(chatHistoryPersistence.tabs[TAB].map((line) => JSON.parse(line.slice(line.indexOf('{'))).id)).toEqual([
            '1',
            '2',
            '3',
            '4',
            '5',
            '6',
            '7',
        ]);
    });

    test('a backlog older than a line already held is sorted before it, then later lines still append', () => {
        recordAndCompare([msg(10, 100), msg(11, 110)]);
        recordAndCompare([msg(12, 50), msg(13, 105)]);
        recordAndCompare([msg(14, 120)]);
        recordAndCompare([msg(15, 115), msg(16, 130)]);
    });

    test('a rendered line recorded out of order in between is not trusted as ordered', () => {
        recordAndCompare([msg(20, 200), msg(21, 210)]);
        // The rendered path appends without sorting, and its stamp is older than the lines held
        chatHistoryPersistence.record(TAB, markup(new Date(BASE_TIME + 150 * 1000), 'rendered older'));
        recordAndCompare([msg(22, 220)]);
        const list = chatHistoryPersistence.tabs[TAB];
        expect(list).toHaveLength(4);
        expect(list[0]).toContain('rendered older');
    });

    test('a line with no readable stamp between stamped ones stays where it was put', () => {
        recordAndCompare([msg(30, 300)]);
        chatHistoryPersistence.record(TAB, '<div class="ChatMessage_chatMessage__xyz">no stamp here</div>');
        recordAndCompare([msg(31, 310)]);
        recordAndCompare([msg(32, 305)]);
        const list = chatHistoryPersistence.tabs[TAB];
        expect(list[1]).toContain('no stamp here');
    });

    test('a data line replaced by its rendered form in place leaves the list sorted', () => {
        recordAndCompare([msg(40, 400), msg(41, 410)]);
        // The rendered copy of 41, stamped a second off: it takes the data line's place
        chatHistoryPersistence.record(TAB, markup(new Date(BASE_TIME + 411 * 1000), 'line 41'));
        recordAndCompare([msg(42, 420)]);
        recordAndCompare([msg(43, 415)]);
    });

    test('the same line twice is taken once and changes nothing', () => {
        recordAndCompare([msg(50, 500)]);
        const held = chatHistoryPersistence.tabs[TAB];
        expect(chatHistoryPersistence.recordWire(CHAN, [msg(50, 500)])).toBe(0);
        expect(chatHistoryPersistence.tabs[TAB]).toBe(held);
    });
});

describe('a read that keeps failing', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
        store.fail = true;
        store.reads = 0;
        chatHistoryPersistence.reset();
        chatHistoryPersistence.enable(() => 150);
    });

    afterEach(() => {
        chatHistoryPersistence.reset();
        vi.useRealTimers();
    });

    test('socket lines do not each start another read, and a later one does once the wait has passed', async () => {
        for (let i = 0; i < 30; i += 1) {
            chatHistoryPersistence.recordWire(CHAN, [msg(100 + i, i)]);
            await settle();
        }
        expect(store.reads).toBe(1);

        vi.setSystemTime(Date.now() + 2500);
        chatHistoryPersistence.recordWire(CHAN, [msg(200, 40)]);
        await settle();
        expect(store.reads).toBe(2);

        // The wait doubled: another 2.5 s is not enough
        vi.setSystemTime(Date.now() + 2500);
        chatHistoryPersistence.recordWire(CHAN, [msg(201, 41)]);
        await settle();
        expect(store.reads).toBe(2);

        vi.setSystemTime(Date.now() + 2000);
        chatHistoryPersistence.recordWire(CHAN, [msg(202, 42)]);
        await settle();
        expect(store.reads).toBe(3);
    });

    test('the wait stops growing at its ceiling', async () => {
        for (let i = 0; i < 12; i += 1) {
            vi.setSystemTime(Date.now() + 61000);
            chatHistoryPersistence.recordWire(CHAN, [msg(300 + i, i)]);
            await settle();
        }
        expect(store.reads).toBe(12);
    });

    test('a read that succeeds clears the wait, and the lines taken meanwhile are kept', async () => {
        chatHistoryPersistence.recordWire(CHAN, [msg(400, 0)]);
        await settle();
        expect(chatHistoryPersistence.loaded).toBe(false);

        store.fail = false;
        vi.setSystemTime(Date.now() + 2500);
        chatHistoryPersistence.recordWire(CHAN, [msg(401, 1)]);
        await settle();
        expect(chatHistoryPersistence.loaded).toBe(true);
        expect(chatHistoryPersistence.tabs[TAB]).toHaveLength(2);
        expect(chatHistoryPersistence.loadRetryAt).toBe(0);
        expect(chatHistoryPersistence.loadFailures).toBe(0);
    });

    test('a reset clears the wait for the next session', async () => {
        chatHistoryPersistence.recordWire(CHAN, [msg(500, 0)]);
        await settle();
        expect(chatHistoryPersistence.loadRetryAt).toBeGreaterThan(Date.now());

        chatHistoryPersistence.reset();
        chatHistoryPersistence.enable(() => 150);
        chatHistoryPersistence.recordWire(CHAN, [msg(501, 1)]);
        await settle();
        expect(store.reads).toBe(2);
    });
});

describe('module-level memos', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        store.fail = false;
        chatHistoryPersistence.reset();
        chatHistoryPersistence.enable(() => 150);
    });

    afterEach(() => {
        chatHistoryPersistence.reset();
        vi.useRealTimers();
    });

    test('a reset clears the wire-line memo', () => {
        const before = clearSpy.calls;
        chatHistoryPersistence.reset();
        expect(clearSpy.calls).toBe(before + 1);
    });

    test('a rendered line read as last year before New Year is read again after it', async () => {
        // 23:00 on Dec 31: a stamp for 12:30 AM on Jan 1 is within the day the game's clock may be ahead, so it
        // reads as Jan 1 of this year. Past midnight the same line is Jan 1 of the next year.
        vi.setSystemTime(new Date(2026, 11, 31, 23, 0, 0));
        await chatHistoryPersistence.load();
        const sent = new Date(2027, 0, 1, 0, 30, 0);
        const rendered = markup(sent, 'line 600');
        chatHistoryPersistence.record(TAB, rendered);
        expect(chatHistoryPersistence.tabs[TAB]).toEqual([rendered]);

        vi.setSystemTime(new Date(2027, 0, 1, 0, 40, 0));
        const wire = { id: 600, chan: CHAN, t: sent.toISOString(), cId: 1, sName: 'Seller', m: 'line 600' };
        chatHistoryPersistence.recordWire(CHAN, [wire]);

        // The data line is the same message as the rendered one: one line, not two
        expect(chatHistoryPersistence.tabs[TAB]).toHaveLength(1);
    });
});

// One game tab: it writes every record itself. The writer locks are tested in chat-history-writer.test.js.
vi.mock('./chat-history-writer.js', async (importOriginal) => ({
    ...(await importOriginal()),
    defaultWriterEnvironment: () => null,
}));
