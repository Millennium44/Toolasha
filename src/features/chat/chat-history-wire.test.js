/** @vitest-environment happy-dom */

/**
 * Lines no pane rendered (issue #1147).
 *
 * The game mounts only the open chat tab's pane, so a line that arrives on any
 * other tab never reaches the DOM and was never recorded. After a server restart
 * the login backlog is empty or short, and every tab nobody had been looking at
 * came back nearly empty. These tests drive the socket handlers the extender
 * registers, with the shapes a live `init_character_data` carried on 2026-11-28.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn(() => true), getSettingValue: vi.fn(() => undefined) },
}));

const observer = vi.hoisted(() => ({ attach: null }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn((name, cls, callback) => {
            observer.attach = callback;
            return () => {};
        }),
        onReady: vi.fn((name, callback) => {
            callback();
            return () => {};
        }),
    },
}));

const wsHandlers = vi.hoisted(() => ({}));
const wsOptions = vi.hoisted(() => ({}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler, options) => {
            wsHandlers[event] = handler;
            wsOptions[event] = options;
        },
        off: (event, handler) => {
            if (wsHandlers[event] === handler) delete wsHandlers[event];
        },
    },
}));

const db = vi.hoisted(() => ({ settings: {}, gate: null }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, store, fallback = null) => db[store]?.[key] ?? fallback),
        tryGetMany: async function (keys, store) {
            const reads = await Promise.all(keys.map((key) => this.tryGet(key, store)));
            if (reads.some((read) => read === null || read === undefined)) return null;
            return new Map(keys.map((key, i) => [key, reads[i]]));
        },
        tryGet: vi.fn(async (key, store) => {
            if (db.gate) await db.gate;
            const bucket = db[store] || {};
            return key in bucket
                ? { found: true, value: JSON.parse(JSON.stringify(bucket[key])) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, store) => {
            db[store] = db[store] || {};
            db[store][key] = JSON.parse(JSON.stringify(value));
            return true;
        }),
        update: vi.fn(async (key, mutate, store) => {
            db[store] = db[store] || {};
            const found = key in db[store];
            const next = mutate(found ? JSON.parse(JSON.stringify(db[store][key])) : undefined, found);
            if (next === undefined) return { written: false, value: db[store][key] };
            db[store][key] = JSON.parse(JSON.stringify(next));
            return { written: true, value: JSON.parse(JSON.stringify(next)) };
        }),
        isQuotaExceeded: vi.fn(() => false),
        onBeforeTeardown: vi.fn(() => () => {}),
    },
}));

const dm = vi.hoisted(() => ({ current: '101', data: null, switching: false, staleSocket: null }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => dm.current,
        get characterData() {
            return dm.data;
        },
        getIsCharacterSwitching: () => dm.switching,
        isFromActiveSocket: (context) => !(context && context.socket && context.socket === dm.staleSocket),
        getBlockedCharacterMap: () => dm.data?.blockedCharacterMap || {},
        getItemDetails: (hrid) => (hrid === '/items/basic_ranged_charm' ? { name: 'Basic Ranged Charm' } : null),
    },
}));
vi.mock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_${dm.current}` }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: vi.fn(),
    fillProfileCommand: vi.fn(),
    findChatInput: vi.fn(() => null),
    getGameCore: vi.fn(() => null),
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));

import config from '../../core/config.js';
import chatHistoryExtender from './chat-history-extender.js';
import chatHistoryPersistence, {
    guildRecordKey,
    SHARED_MAX_TOTAL_CHARS,
    applyCaps,
    mergeSharedRecord,
    publicRecordKey,
} from './chat-history-persistence.js';
import { parseWireTime, WIRE_LINE_PREFIX, wireEntryFrom, wireLineFrom } from './chat-wire-line.js';

/** Trade's own record: each public channel has one. */
const TRADE_KEY = publicRecordKey('/chat_channel_types/trade');

const BASE = 'toolasha_local_chatHistory';
const ownKey = (id) => `${BASE}_${id}`;
const TRADE_CHAN = '/chat_channel_types/trade';
const GUILD_CHAN = '/chat_channel_types/guild';
const PARTY_CHAN = '/chat_channel_types/party';
const TRADE = `tab2:ch:${TRADE_CHAN}`;
const GUILD = `tab2:ch:${GUILD_CHAN}`;
const PARTY = `tab2:ch:${PARTY_CHAN}`;

// The two entries below are copied from a live test-server `init_character_data` (2026-11-28).
const LISTINGS = JSON.stringify([
    {
        linkType: '/chat_link_types/market_listing',
        itemHrid: '/items/basic_ranged_charm',
        itemCount: 1,
        isSell: true,
        price: 98000000000,
    },
]);
const TRADE_ENTRY = {
    id: 2647597,
    chan: TRADE_CHAN,
    t: '2026-11-28T13:37:39.253853078Z',
    cId: 32498,
    sName: 'jcf12345',
    m: '{{0}}',
    linksMetadata: LISTINGS,
};
const GUILD_ENTRY = {
    id: 2651258,
    chan: GUILD_CHAN,
    t: '2026-11-29T00:03:05.177972672Z',
    cId: 0,
    isSystemMessage: true,
    m: 'systemChatMessage.characterLeveledUp',
    systemMetadata: '{"level":"160","name":"CryptoTest","skillHrid":"/skills/crafting"}',
};

/** A trade line of the shape above, `minutes` after it. */
const tradeAt = (id, minutes, m = `wts item ${id}`, sName = 'Seller') => ({
    id,
    chan: TRADE_CHAN,
    t: new Date(parseWireTime(TRADE_ENTRY.t) + minutes * 60000 + 253).toISOString(),
    cId: 40000 + (Number(id) % 1000),
    sName,
    m,
});
const PARTY_ENTRY = {
    id: 9100001,
    chan: PARTY_CHAN,
    t: '2026-11-28T14:00:01.5Z',
    cId: 555,
    sName: 'Pal',
    m: 'party plan',
};
const WHISPER_ENTRY = {
    id: 9200001,
    chan: '/chat_channel_types/whisper',
    t: '2026-11-28T14:00:02.5Z',
    cId: 556,
    sName: 'Secret',
    m: 'whisper secret words',
};

const loginData = (overrides = {}) => ({
    character: { id: dm.current },
    guild: { id: 'g1' },
    guildCharacterMap: { [dm.current]: { characterID: dm.current, guildID: 'g1' } },
    chatHistoryByChannelMap: {},
    guildChatHistory: [],
    partyChatHistory: [],
    whisperChatHistory: [],
    moderatorChatHistory: [],
    blockedCharacterMap: {},
    ...overrides,
});

// `setImmediate`, not a zero timeout: on Windows each timeout waits for the next ~15 ms clock tick.
const settle = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => globalThis.setImmediate(resolve));
};

/** Whether {@link gameStamp} draws the date; the game also draws `[h:mm:ss AM]` alone. */
const stampStyle = { dated: true };

/** The stamp the game draws, `[M/D h:mm:ss AM] `, in local time. */
function gameStamp(t) {
    const date = new Date(parseWireTime(t));
    const hours = date.getHours();
    const pad = (n) => String(n).padStart(2, '0');
    const period = hours < 12 ? 'AM' : 'PM';
    const h12 = hours % 12 === 0 ? 12 : hours % 12;
    const time = `${h12}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${period}`;
    return stampStyle.dated ? `[${date.getMonth() + 1}/${date.getDate()} ${time}] ` : `[${time}] `;
}

/** A chat line as the game renders it. */
function rendered({ t, sName, m, linksMetadata }) {
    const el = document.createElement('div');
    el.className = 'ChatMessage_chatMessage__xyz';
    const links = linksMetadata ? JSON.parse(linksMetadata) : [];
    const prose = m.replace(/\{\{\d+\}\}/g, '');
    el.innerHTML =
        `<span class="ChatMessage_timestamp__q1">${gameStamp(t)}</span>` +
        '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
        '<div class="CharacterName_characterName__2FqyZ">' +
        `<div class="CharacterName_name__1amXp"><span>${sName}</span></div></div></span>` +
        `<span>: ${prose}</span>` +
        links
            .map(
                (link) =>
                    '<span class="ChatMessage_linkContainer__z"><div class="Item_itemContainer__b">' +
                    `<svg><use href="#${link.itemHrid.split('/').pop()}"></use></svg></div></span>`
            )
            .join('');
    return el;
}

/** The Trade tab open, its pane holding `lines`. */
function mountTrade(lines = []) {
    document.body.innerHTML =
        '<div id="root"><div class="Chat_tabsComponentContainer__x">' +
        `<button role="tab" aria-selected="true" data-mention-channel="${TRADE_CHAN}">Trade</button>` +
        '</div><div class="ChatHistory_chatHistory__abc"></div></div>';
    const container = document.querySelector('.ChatHistory_chatHistory__abc');
    for (const line of lines) container.appendChild(line);
    return container;
}

const wireOf = (key, tabKey) => db.settings[key]?.wire?.[tabKey] || [];
const tabsOf = (key, tabKey) => db.settings[key]?.tabs?.[tabKey] || [];
const wireIds = (key, tabKey) => wireOf(key, tabKey).map((entry) => entry.id);
const bufferLines = (container) => [
    ...container.querySelectorAll('.mwi-history-buffer > [class*="ChatMessage_chatMessage"]'),
];

async function startSession(data = loginData()) {
    dm.data = data;
    chatHistoryExtender.initialize();
    await settle();
}

describe('lines no pane rendered', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
        db.settings = {};
        db.gate = null;
        dm.current = '101';
        dm.switching = false;
        dm.data = null;
        observer.attach = null;
        stampStyle.dated = true;
        document.body.innerHTML = '<div id="root"></div>';
    });

    afterEach(async () => {
        await chatHistoryExtender.disable();
        await settle();
        document.body.innerHTML = '';
        vi.useRealTimers();
    });

    test('a login backlog for tabs nobody opened is kept, each in its own record', async () => {
        await startSession(
            loginData({
                chatHistoryByChannelMap: { trade: [TRADE_ENTRY] },
                guildChatHistory: [GUILD_ENTRY],
                partyChatHistory: [PARTY_ENTRY],
                whisperChatHistory: [WHISPER_ENTRY],
            })
        );
        expect(await chatHistoryPersistence.flush(true)).toBe(true);

        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['2647597']);
        expect(wireIds(guildRecordKey('g1'), GUILD)).toEqual(['2651258']);
        expect(wireIds(ownKey('101'), PARTY)).toEqual(['9100001']);
        // Party stays the character's; the whisper is never kept from the socket at all.
        expect(JSON.stringify(db.settings[TRADE_KEY])).not.toContain('9100001');
        expect(JSON.stringify(db.settings[guildRecordKey('g1')])).not.toContain('9100001');
        expect(JSON.stringify(db.settings)).not.toContain('whisper secret words');
        expect(JSON.stringify(db.settings)).not.toContain('9200001');
    });

    test('listens to chat lines at arrival: the game draws the node from the same frame', async () => {
        await startSession(loginData({}));
        expect(wsOptions.chat_message_received).toEqual({ atArrival: true });
        expect(wsOptions.chat_message_updated).toEqual({ atArrival: true });
    });

    test('an older build reading the record finds only markup in tabs', async () => {
        db.settings[TRADE_KEY] = {
            v: 1,
            savedAt: 1,
            tabs: { [TRADE]: [rendered(tradeAt(1, -30)).outerHTML] },
            live: {},
        };
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [TRADE_ENTRY] } }));
        await chatHistoryPersistence.flush(true);

        const record = db.settings[TRADE_KEY];
        expect(record.v).toBe(1);
        for (const list of Object.values(record.tabs)) {
            for (const html of list) {
                expect(html.startsWith('<')).toBe(true);
                expect(html).not.toContain(WIRE_LINE_PREFIX);
            }
        }
        expect(record.tabs[TRADE]).toHaveLength(1);
        expect(record.wire[TRADE]).toHaveLength(1);
        expect(typeof record.wire[TRADE][0]).toBe('object');
    });

    test('an empty backlog, then live lines on an unmounted tab, are kept', async () => {
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));
        wsHandlers.chat_message_received({ type: 'chat_message_received', message: TRADE_ENTRY });
        wsHandlers.chat_message_received({ type: 'chat_message_received', message: PARTY_ENTRY });
        wsHandlers.chat_message_received({ type: 'chat_message_received', message: WHISPER_ENTRY });
        await chatHistoryPersistence.flush(true);

        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['2647597']);
        expect(wireIds(ownKey('101'), PARTY)).toEqual(['9100001']);
        expect(JSON.stringify(db.settings)).not.toContain('9200001');
    });

    test('a message the departing character socket delivers after a switch is not recorded', async () => {
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));
        const stale = { id: 'old-socket' };
        dm.staleSocket = stale;
        try {
            wsHandlers.chat_message_received({ message: PARTY_ENTRY }, { socket: stale });
            wsHandlers.init_character_data(loginData({ partyChatHistory: [PARTY_ENTRY] }), { socket: stale });
            wsHandlers.chat_message_received({ message: TRADE_ENTRY }, { socket: { id: 'active' } });
            await chatHistoryPersistence.flush(true);
        } finally {
            dm.staleSocket = null;
        }
        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['2647597']);
        expect(JSON.stringify(db.settings)).not.toContain('9100001');
    });

    test('a short backlog adds to the history already on disk, in send order', async () => {
        const older = rendered(tradeAt(1, -60)).outerHTML;
        db.settings[TRADE_KEY] = { v: 1, savedAt: 1, tabs: { [TRADE]: [older] }, live: {} };
        // Older than the stored line, never rendered: lands before it
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [tradeAt(5, -90), tradeAt(6, -10)] } }));
        await chatHistoryPersistence.flush(true);

        const lines = chatHistoryPersistence.messagesFor(TRADE);
        expect(lines).toHaveLength(3);
        expect(lines[0].startsWith(WIRE_LINE_PREFIX)).toBe(true);
        expect(lines[1]).toBe(older);
        expect(lines[2].startsWith(WIRE_LINE_PREFIX)).toBe(true);
        expect(tabsOf(TRADE_KEY, TRADE)).toEqual([older]);
    });

    test('a line already stored as markup takes the backlog id instead of a second copy', async () => {
        const stored = rendered(TRADE_ENTRY).outerHTML;
        db.settings[TRADE_KEY] = { v: 1, savedAt: 1, tabs: { [TRADE]: [stored] }, live: {} };
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [TRADE_ENTRY] } }));
        await chatHistoryPersistence.flush(true);

        expect(wireOf(TRADE_KEY, TRADE)).toEqual([]);
        const [markup] = tabsOf(TRADE_KEY, TRADE);
        expect(tabsOf(TRADE_KEY, TRADE)).toHaveLength(1);
        expect(markup).toContain('data-mwi-msg-id="2647597"');
    });

    test.each([
        ['a dated', true],
        ['an undated', false],
    ])(
        'the tab opened later draws its unrendered lines above the live ones, once each (%s stamp)',
        async (_, dated) => {
            stampStyle.dated = dated;
            const unseen = tradeAt(10, -120, 'nobody saw this');
            const shown = tradeAt(11, -5, 'on screen');
            // Last session's socket lines; the pane now shows the second one, rendered, from the new backlog.
            db.settings[TRADE_KEY] = {
                v: 1,
                savedAt: 1,
                tabs: {},
                wire: {
                    [TRADE]: [
                        {
                            id: '10',
                            chan: TRADE_CHAN,
                            t: unseen.t,
                            cId: 1,
                            sName: 'Seller',
                            m: unseen.m,
                            sys: false,
                            links: '',
                            meta: '',
                        },
                    ],
                },
                live: {},
            };
            const container = mountTrade([rendered(shown)]);
            await startSession(loginData({ chatHistoryByChannelMap: { trade: [shown] } }));

            const buffered = bufferLines(container);
            expect(buffered.map((el) => el.textContent)).toEqual([expect.stringContaining('nobody saw this')]);
            expect(buffered[0].dataset.mwiWire).toBe('1');
            expect(buffered[0].querySelector('[data-mwi-restored-sender]').dataset.mwiRestoredSender).toBe('Seller');

            await chatHistoryPersistence.flush(true);
            // The rendered line's message came as data, and stays stored as data.
            expect(wireIds(TRADE_KEY, TRADE)).toEqual(['10', '11']);
            expect(tabsOf(TRADE_KEY, TRADE)).toEqual([]);
            expect(container.querySelector('.ChatMessage_chatMessage__xyz:not([data-mwi-wire])').dataset.mwiMsgId).toBe(
                '11'
            );
        }
    );

    test.each([
        ['a dated', true],
        ['an undated', false],
    ])(
        'a backlog that renders after the restore takes the place of the plain lines drawn for it (%s stamp)',
        async (_, dated) => {
            stampStyle.dated = dated;
            const first = tradeAt(20, -50, 'first');
            const second = tradeAt(21, -40, 'second');
            const container = mountTrade();
            await startSession(loginData({ chatHistoryByChannelMap: { trade: [first, second] } }));
            // The pane had no lines yet, so both were drawn from the socket's copy.
            expect(bufferLines(container).map((el) => el.dataset.mwiMsgId)).toEqual(['20', '21']);

            container.appendChild(rendered(second));
            await settle();

            expect(bufferLines(container).map((el) => el.dataset.mwiMsgId)).toEqual(['20']);
            await chatHistoryPersistence.flush(true);
            expect(wireIds(TRADE_KEY, TRADE)).toEqual(['20', '21']);
            expect(tabsOf(TRADE_KEY, TRADE)).toEqual([]);
        }
    );

    test('a deleted data line leaves the record and is remembered as deleted', async () => {
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [TRADE_ENTRY, tradeAt(30, 5)] } }));
        await wsHandlers.chat_message_updated({
            message: { id: TRADE_ENTRY.id, chan: TRADE_CHAN, isDeleted: true, deleteReason: 'self' },
        });
        await chatHistoryPersistence.flush(true);

        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['30']);
        expect(db.settings[TRADE_KEY].deleted).toContain('2647597');
        // Received again (a reconnect's backlog), it does not come back.
        wsHandlers.init_character_data(loginData({ chatHistoryByChannelMap: { trade: [TRADE_ENTRY] } }));
        await chatHistoryPersistence.flush(true);
        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['30']);
    });

    test("another character's backlog, and lines during a switch, are refused", async () => {
        await startSession(loginData());
        wsHandlers.init_character_data({ ...loginData({ partyChatHistory: [PARTY_ENTRY] }), character: { id: '202' } });
        dm.switching = true;
        wsHandlers.chat_message_received({ message: tradeAt(40, 1) });
        dm.switching = false;
        wsHandlers.chat_message_received({ message: tradeAt(41, 2) });
        await chatHistoryPersistence.flush(true);

        expect(JSON.stringify(db.settings)).not.toContain('9100001');
        expect(JSON.stringify(db.settings)).not.toContain('"40"');
        // The same path, for this character and outside a switch, does record.
        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['41']);
    });

    test('on the open tab, the socket copy and the rendered copy are one line', async () => {
        const container = mountTrade();
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));
        const live = tradeAt(70, 1, 'hello trade');
        wsHandlers.chat_message_received({ message: live });
        container.appendChild(rendered(live));
        await settle();
        await chatHistoryPersistence.flush(true);

        // One line, kept in its data form (~300 characters, against ~1k of markup).
        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['70']);
        expect(tabsOf(TRADE_KEY, TRADE)).toEqual([]);
        expect(bufferLines(container)).toHaveLength(0);
        expect(container.querySelector('.ChatMessage_chatMessage__xyz:not([data-mwi-wire])').dataset.mwiMsgId).toBe(
            '70'
        );
    });

    test('a rendered line with no data form is stored as markup', async () => {
        const container = mountTrade();
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));
        // Rendered with no socket message behind it (a tab the tracker could not name before, say).
        container.appendChild(rendered(tradeAt(75, 1, 'markup only')));
        await settle();
        await chatHistoryPersistence.flush(true);
        expect(wireIds(TRADE_KEY, TRADE)).toEqual([]);
        expect(tabsOf(TRADE_KEY, TRADE)).toHaveLength(1);
    });

    test('a tab stored as data lines restores once each against the live pane after a reload', async () => {
        const older = tradeAt(80, -30, 'older line');
        const newer = tradeAt(81, -10, 'newer line');
        let container = mountTrade();
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));
        for (const message of [older, newer]) {
            wsHandlers.chat_message_received({ message });
            container.appendChild(rendered(message));
        }
        await settle();
        await chatHistoryPersistence.flush(true);
        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['80', '81']);
        expect(tabsOf(TRADE_KEY, TRADE)).toEqual([]);

        // Reload: the game's backlog shows the newer line live again.
        await chatHistoryExtender.disable();
        chatHistoryPersistence.reset();
        container = mountTrade([rendered(newer)]);
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [newer] } }));
        expect(bufferLines(container).map((el) => el.textContent)).toEqual([expect.stringContaining('older line')]);
        expect(container.querySelectorAll('.ChatMessage_chatMessage__xyz:not([data-mwi-wire])')).toHaveLength(1);
    });

    test('a switch while the first read is in flight files each backlog under its own character', async () => {
        let open;
        db.gate = new Promise((resolve) => {
            open = resolve;
        });
        await startSession(loginData({ partyChatHistory: [PARTY_ENTRY] }));
        // The switch: the departing session goes down, the arriving one starts with its own login.
        const finalFlush = chatHistoryExtender.disable();
        dm.current = '202';
        const theirs = { ...PARTY_ENTRY, id: 9100002, m: 'their plan' };
        await startSession(loginData({ partyChatHistory: [theirs] }));
        db.gate = null;
        open();
        await finalFlush;
        await settle();
        await chatHistoryPersistence.flush(true);

        expect(wireIds(ownKey('101'), PARTY)).toEqual(['9100001']);
        expect(wireIds(ownKey('202'), PARTY)).toEqual(['9100002']);
    });

    test("a guild backlog is taken only for the session's guild, and a guild change keeps each guild's lines apart", async () => {
        await startSession(loginData({ guildChatHistory: [GUILD_ENTRY] }));
        // A reconnect whose payload names another guild than this session's records are for.
        const other = { ...GUILD_ENTRY, id: 2651300 };
        wsHandlers.init_character_data(
            loginData({
                guild: { id: 'g2' },
                guildCharacterMap: { 101: { guildID: 'g2' } },
                guildChatHistory: [other],
            })
        );
        await chatHistoryPersistence.flush(true);
        expect(wireIds(guildRecordKey('g1'), GUILD)).toEqual(['2651258']);
        expect(JSON.stringify(db.settings)).not.toContain('2651300');

        // The roster moves the character to g2; then a g2 line arrives on the socket.
        wsHandlers.guild_characters_updated({ guildCharacterMap: { 101: { characterID: '101', guildID: 'g2' } } });
        await settle();
        wsHandlers.chat_message_received({ message: { ...GUILD_ENTRY, id: 2651400 } });
        await chatHistoryPersistence.flush(true);

        expect(wireIds(guildRecordKey('g1'), GUILD)).toEqual(['2651258']);
        expect(wireIds(guildRecordKey('g2'), GUILD)).toEqual(['2651400']);
    });

    test('a backlog entry naming another channel than its list, or a blocked sender, is refused', async () => {
        await startSession(
            loginData({
                chatHistoryByChannelMap: {
                    trade: [PARTY_ENTRY, { ...TRADE_ENTRY, cId: 777, id: 2647598 }, TRADE_ENTRY],
                },
                blockedCharacterMap: { 777: 'Pest' },
            })
        );
        wsHandlers.chat_message_received({ message: { ...tradeAt(50, 1), sName: 'Pest', cId: 778 } });
        await chatHistoryPersistence.flush(true);

        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['2647597']);
        expect(JSON.stringify(db.settings[TRADE_KEY])).not.toContain('9100001');
    });

    test('socket lines are held to the per-tab cap, oldest first', async () => {
        const many = Array.from({ length: 400 }, (_, i) => tradeAt(1000 + i, i));
        await startSession(loginData({ chatHistoryByChannelMap: { trade: many } }));
        await chatHistoryPersistence.flush(true);

        const ids = wireIds(TRADE_KEY, TRADE);
        // 150 older lines plus the 200 a tab whose live count is unknown is allowed.
        expect(ids).toHaveLength(350);
        expect(ids[ids.length - 1]).toBe('1399');
        expect(ids).not.toContain('1000');
    });

    test('an older data line stored after undated markup is still drawn, ahead of newer data lines', async () => {
        stampStyle.dated = false;
        const older = tradeAt(83, -100, 'one pm line from the backlog');
        const between = tradeAt(84, -70, 'also from the backlog');
        const stored = tradeAt(85, -50, 'two pm markup');
        const newer = tradeAt(86, -10, 'newest');
        const entry = (line, at) => ({
            id: String(line.id),
            chan: TRADE_CHAN,
            t: line.t,
            cId: 1,
            sName: 'Seller',
            m: line.m,
            sys: false,
            links: '',
            meta: '',
            at,
        });
        // The older backlog line was appended after the newer markup, and saved there.
        db.settings[TRADE_KEY] = {
            v: 1,
            savedAt: 1,
            tabs: { [TRADE]: [rendered(stored).outerHTML] },
            wire: { [TRADE]: [entry(older, 1), entry(between, 1)] },
            live: {},
        };
        const container = mountTrade([rendered(stored), rendered(newer)]);
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));

        expect(bufferLines(container).map((el) => el.dataset.mwiMsgId)).toEqual(['83', '84']);
    });

    test('a reconnect that re-renders the Guild pane keeps its confirmed guild once the quarantine ends', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
        await startSession(loginData({ guildChatHistory: [GUILD_ENTRY] }));
        // The reconnect's login names this session's guild; then the pane replaces its backlog, no roster follows.
        wsHandlers.init_character_data(loginData());
        chatHistoryPersistence.beginGuildTransition();
        wsHandlers.chat_message_received({ message: levelUp(2651600, '2026-11-29T02:00:00.5Z', 'Later') });
        vi.advanceTimersByTime(16000);
        wsHandlers.chat_message_received({ message: levelUp(2651601, '2026-11-29T02:00:05.5Z', 'Later') });
        await chatHistoryPersistence.flush(true);

        expect(wireIds(guildRecordKey('g1'), GUILD)).toEqual(['2651258', '2651600', '2651601']);
    });

    test('a quarantine that began unconfirmed does not confirm a guild when it ends', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
        await startSession(loginData({ guildChatHistory: [GUILD_ENTRY] }));
        // A reconnect naming another guild, no roster yet.
        wsHandlers.init_character_data(
            loginData({ guild: { id: 'g2' }, guildCharacterMap: { 101: { guildID: 'g2' } } })
        );
        chatHistoryPersistence.beginGuildTransition();
        wsHandlers.chat_message_received({ message: levelUp(2651700, '2026-11-29T02:00:00.5Z', 'Newbie') });
        vi.advanceTimersByTime(16000);
        await chatHistoryPersistence.flush(true);

        expect(JSON.stringify(db.settings)).not.toContain('2651700');
    });

    test('after a reload with undated stamps, a data line older than the live lines is still drawn', async () => {
        stampStyle.dated = false;
        const unseen = tradeAt(80, -100, 'arrived while Global was open');
        const stored = tradeAt(81, -50, 'seen last session');
        const newer = tradeAt(82, -10, 'newest');
        const storedMarkup = rendered(stored).outerHTML;
        db.settings[TRADE_KEY] = {
            v: 1,
            savedAt: 1,
            tabs: { [TRADE]: [storedMarkup] },
            // As this build writes it: the data line was before the first markup line
            wire: {
                [TRADE]: [
                    {
                        id: '80',
                        chan: TRADE_CHAN,
                        t: unseen.t,
                        cId: 1,
                        sName: 'Seller',
                        m: unseen.m,
                        sys: false,
                        links: '',
                        meta: '',
                        at: 0,
                    },
                ],
            },
            live: {},
        };
        const container = mountTrade([rendered(stored), rendered(newer)]);
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));

        expect(bufferLines(container).map((el) => el.dataset.mwiMsgId)).toEqual(['80']);
        await chatHistoryPersistence.flush(true);
        // Written back with its place, ahead of both rendered lines.
        expect(wireOf(TRADE_KEY, TRADE)).toEqual([expect.objectContaining({ id: '80', at: 0 })]);
    });

    test('a backlog map keyed by full channel hrids is read the same', async () => {
        const general = { ...tradeAt(90, 1), chan: '/chat_channel_types/general' };
        await startSession(loginData({ chatHistoryByChannelMap: { '/chat_channel_types/general': [general] } }));
        await chatHistoryPersistence.flush(true);
        expect(wireIds(publicRecordKey('/chat_channel_types/general'), 'tab2:ch:/chat_channel_types/general')).toEqual([
            '90',
        ]);
    });

    test('each public channel has its own budget: unopened channels and Trade take nothing from each other', async () => {
        // Trade, the tab the player reads, near the whole budget on its own; long lines, as guild lines with
        // icons and badges are.
        const padding = 'x'.repeat(750);
        const markup = Array.from(
            { length: 340 },
            (_, i) => rendered(tradeAt(5000 + i, -2000 + i, `${padding}${i}`)).outerHTML
        );
        const size = markup.reduce((sum, html) => sum + html.length, 0);
        expect(size).toBeLessThan(SHARED_MAX_TOTAL_CHARS);
        expect(size).toBeGreaterThan(SHARED_MAX_TOTAL_CHARS - 60000);
        db.settings[TRADE_KEY] = { v: 1, savedAt: 1, tabs: { [TRADE]: markup }, live: { [TRADE]: 200 } };
        // Seven channels nobody opened, a full backlog each.
        const channels = ['general', 'beginner', 'recruit', 'ironcow', 'chinese', 'english', 'russian'];
        const byChannel = Object.fromEntries(
            channels.map((name, c) => [
                name,
                Array.from({ length: 100 }, (_, i) => ({
                    ...tradeAt(70000 + c * 1000 + i, i, `backlog line ${i} in ${name}`),
                    chan: `/chat_channel_types/${name}`,
                })),
            ])
        );
        await startSession(loginData({ chatHistoryByChannelMap: byChannel }));
        await chatHistoryPersistence.flush(true);

        // Every unopened channel keeps its whole backlog, in a record of its own...
        for (const name of channels) {
            const ids = wireIds(publicRecordKey(`/chat_channel_types/${name}`), `tab2:ch:/chat_channel_types/${name}`);
            expect(ids.length).toBe(100);
            expect(ids[ids.length - 1]).toBe(String(70000 + channels.indexOf(name) * 1000 + 99));
        }
        // ...and Trade, in its own record, gives up nothing to them.
        expect(tabsOf(TRADE_KEY, TRADE)).toEqual(markup);
    });

    test('a character record over its budget gives up legacy markup before current socket lines', async () => {
        // Public lines from before the shared records, held in the character's own record as legacy.
        const padding = 'x'.repeat(2700);
        const legacy = Array.from(
            { length: 340 },
            (_, i) => rendered(tradeAt(6000 + i, -3000 + i, `${padding}${i}`)).outerHTML
        );
        db.settings[ownKey('101')] = { v: 1, savedAt: 1, tabs: {}, legacy: { [TRADE]: legacy }, live: {} };
        const party = Array.from({ length: 150 }, (_, i) => ({
            ...PARTY_ENTRY,
            id: 9300000 + i,
            t: new Date(parseWireTime(PARTY_ENTRY.t) + i * 1000).toISOString(),
            m: `party line ${i} ${'p'.repeat(200)}`,
        }));
        await startSession(loginData({ partyChatHistory: party }));
        await chatHistoryPersistence.flush(true);

        expect(wireIds(ownKey('101'), PARTY)).toHaveLength(150);
        expect(db.settings[ownKey('101')].legacy[TRADE].length).toBeLessThan(340);
    });

    test('a shared merge keeps one rendered line for a message, whichever form landed first', () => {
        const live = { ...TRADE_ENTRY, m: 'the same message' };
        const data = wireLineFrom(wireEntryFrom(live));
        const markup = rendered(live).outerHTML.replace('<div', '<div data-mwi-msg-id="2647597"');
        const unnamed = rendered(live).outerHTML;
        const one = (record) => {
            expect(record.tabs[TRADE]).toHaveLength(1);
            expect(record.tabs[TRADE][0]).toContain('data-mwi-msg-id="2647597"');
            expect(record.wire?.[TRADE]).toBeUndefined();
        };

        const dataFirst = mergeSharedRecord(undefined, { tabs: { [TRADE]: [data] }, at: 1 });
        expect(dataFirst.wire[TRADE]).toHaveLength(1);
        one(mergeSharedRecord(dataFirst, { tabs: { [TRADE]: [markup] }, at: 2 }));
        // The rendered copy without an id is paired by what it says, and takes the id.
        one(mergeSharedRecord(dataFirst, { tabs: { [TRADE]: [unnamed] }, at: 2 }));

        const markupFirst = mergeSharedRecord(undefined, { tabs: { [TRADE]: [markup] }, at: 1 });
        one(mergeSharedRecord(markupFirst, { tabs: { [TRADE]: [data] }, at: 2 }));
    });

    test('a plain line shows links, system messages and typed text as text', async () => {
        const typed = {
            ...tradeAt(60, -30, '<img src=x onerror="window.__pwned=1"> {{0}} cheap'),
            linksMetadata: LISTINGS,
        };
        const container = mountTrade();
        await startSession(
            loginData({
                chatHistoryByChannelMap: { trade: [TRADE_ENTRY, typed] },
            })
        );
        const byId = (id) => bufferLines(container).find((el) => el.dataset.mwiMsgId === id);
        const listing = byId('2647597');
        const typedLine = byId('60');

        const item = listing.querySelector('[data-mwi-restored-item]');
        expect(item.dataset.mwiRestoredItem).toBe('/items/basic_ranged_charm');
        expect(item.textContent).toContain('Basic Ranged Charm');
        expect(listing.querySelector('[data-mwi-restored-sender]').dataset.mwiRestoredSender).toBe('jcf12345');
        expect(typedLine.querySelector('img')).toBeNull();
        expect(typedLine.textContent).toContain('<img src=x');
        expect(window.__pwned).toBeUndefined();

        const guildLine = (await import('./chat-wire-line.js')).buildWireLineElement(
            `${WIRE_LINE_PREFIX}${JSON.stringify({ id: '2651258', chan: GUILD_CHAN, t: GUILD_ENTRY.t, cId: 0, sName: '', m: GUILD_ENTRY.m, sys: true, links: '', meta: GUILD_ENTRY.systemMetadata })}`
        );
        expect(guildLine.textContent).toContain('CryptoTest reached Crafting 160');
    });
    /** A system line as the game renders it: no sender element. */
    const systemRendered = (t, text, id) => {
        const el = document.createElement('div');
        el.className = 'ChatMessage_chatMessage__xyz';
        if (id) el.dataset.mwiMsgId = id;
        el.innerHTML = `<span class="ChatMessage_timestamp__q1">${gameStamp(t)}</span><span>${text}</span>`;
        return el.outerHTML;
    };
    const levelUp = (id, t, name) => ({
        ...GUILD_ENTRY,
        id,
        t,
        systemMetadata: JSON.stringify({ level: '160', name, skillHrid: '/skills/crafting' }),
    });

    test('a system data line never pairs with another system line on time alone', () => {
        // Two level-ups a second apart; only the second's rendered copy is stored, with no id.
        const firstT = '2026-11-28T14:00:00.200Z';
        const secondT = '2026-11-28T14:00:01.400Z';
        const secondMarkup = systemRendered(secondT, '🎉 Bo reached Crafting 160!');
        const stored = { v: 1, savedAt: 1, tabs: { [GUILD]: [secondMarkup] }, live: {} };
        const merged = mergeSharedRecord(stored, {
            tabs: { [GUILD]: [wireLineFrom(wireEntryFrom(levelUp(5001, firstT, 'Al')))] },
            at: 2,
        });

        expect(merged.tabs[GUILD]).toEqual([secondMarkup]);
        expect(merged.wire[GUILD].map((entry) => entry.id)).toEqual(['5001']);
    });

    test('two rendered lines that share an id are not merged into one', () => {
        // An id a content match put on the wrong rendered line (an earlier build) must not cost a real line.
        const wrong = systemRendered('2026-11-28T14:00:01.400Z', '🎉 Bo reached Crafting 160!', '5001');
        const right = systemRendered('2026-11-28T14:00:00.200Z', '🎉 Al reached Crafting 160!', '5001');
        const stored = { v: 1, savedAt: 1, tabs: { [GUILD]: [wrong] }, live: {} };
        const merged = mergeSharedRecord(stored, { tabs: { [GUILD]: [right] }, at: 2 });

        expect(merged.tabs[GUILD]).toHaveLength(2);
        expect(merged.tabs[GUILD]).toEqual(expect.arrayContaining([wrong, right]));
    });

    test('a system message this build cannot put in words is not kept; a level-up is', async () => {
        const unknown = { ...GUILD_ENTRY, id: 2651299, m: 'systemChatMessage.somethingNew', systemMetadata: '{}' };
        await startSession(loginData({ guildChatHistory: [unknown, GUILD_ENTRY] }));
        await chatHistoryPersistence.flush(true);

        expect(wireIds(guildRecordKey('g1'), GUILD)).toEqual(['2651258']);
        expect(JSON.stringify(db.settings)).not.toContain('somethingNew');
    });

    test('the per-tab cap gives up a data line before a rendered line as old as it', () => {
        const markup = systemRendered('2026-11-28T14:00:00.200Z', '🎉 Al reached Crafting 160!');
        const twin = wireLineFrom(wireEntryFrom(levelUp(5001, '2026-11-28T14:00:00.900Z', 'Al')));
        const newer = [1, 2].map((m) => rendered(tradeAt(100 + m, 30 * m)).outerHTML);
        const tabs = { [GUILD]: [markup, twin, ...newer] };
        applyCaps(tabs, 3);

        expect(tabs[GUILD]).toEqual([markup, ...newer]);
    });

    test('after a reconnect naming another guild, live Guild lines wait for the roster', async () => {
        await startSession(loginData({ guildChatHistory: [GUILD_ENTRY] }));
        // The reconnect's login names g2; the roster that moves this session to g2 has not come yet.
        wsHandlers.init_character_data(
            loginData({ guild: { id: 'g2' }, guildCharacterMap: { 101: { guildID: 'g2' } } })
        );
        wsHandlers.chat_message_received({ message: levelUp(2651500, '2026-11-29T01:00:00.5Z', 'Newbie') });
        await chatHistoryPersistence.flush(true);
        expect(JSON.stringify(db.settings[guildRecordKey('g1')])).not.toContain('2651500');
        expect(wireIds(guildRecordKey('g1'), GUILD)).toEqual(['2651258']);

        wsHandlers.guild_characters_updated({ guildCharacterMap: { 101: { characterID: '101', guildID: 'g2' } } });
        await settle();
        await chatHistoryPersistence.flush(true);
        expect(wireIds(guildRecordKey('g2'), GUILD)).toEqual(['2651500']);
        expect(JSON.stringify(db.settings[guildRecordKey('g1')])).not.toContain('2651500');
    });

    test('with the mention tracker off, nothing is kept from the socket', async () => {
        config.getSetting.mockImplementation((key) => key !== 'chat_mentionTracker');
        try {
            await startSession(loginData({ chatHistoryByChannelMap: { trade: [TRADE_ENTRY] } }));
            wsHandlers.chat_message_received({ message: tradeAt(95, 1) });
            await chatHistoryPersistence.flush(true);
            expect(JSON.stringify(db.settings)).not.toContain('2647597');
            expect(JSON.stringify(db.settings)).not.toContain('"95"');
        } finally {
            config.getSetting.mockImplementation(() => true);
        }
    });

    test('an emptied quarantine list does not hide the working record from the id lookup', async () => {
        const line = { ...tradeAt(96, 1, 'guild hello'), chan: GUILD_CHAN };
        await startSession(loginData({ guildChatHistory: [line] }));
        chatHistoryPersistence.beginGuildTransition();
        chatHistoryPersistence.guildQuarantine.lines[GUILD] = [];

        expect(chatHistoryPersistence.wireIdFor(GUILD, rendered(line).outerHTML)).toBe('96');
    });

    test('a stored data line under another channel is not read back', async () => {
        db.settings[TRADE_KEY] = {
            v: 1,
            savedAt: 1,
            tabs: {},
            wire: {
                [TRADE]: [
                    {
                        id: '9100001',
                        chan: PARTY_CHAN,
                        t: PARTY_ENTRY.t,
                        cId: 555,
                        sName: 'Pal',
                        m: 'party plan',
                        sys: false,
                        links: '',
                        meta: '',
                        at: 0,
                    },
                    {
                        id: '97',
                        chan: TRADE_CHAN,
                        t: PARTY_ENTRY.t,
                        cId: 1,
                        sName: 'Seller',
                        m: 'wts',
                        sys: false,
                        links: '',
                        meta: '',
                        at: 0,
                    },
                ],
            },
            live: {},
        };
        await startSession(loginData());
        await chatHistoryPersistence.load();
        expect(
            chatHistoryPersistence.messagesFor(TRADE).map((line) => JSON.parse(line.slice(WIRE_LINE_PREFIX.length)).id)
        ).toEqual(['97']);
    });
});

// One game tab: it writes every record itself. The writer locks are tested in chat-history-writer.test.js.
vi.mock('./chat-history-writer.js', async (importOriginal) => ({
    ...(await importOriginal()),
    defaultWriterEnvironment: () => null,
}));
