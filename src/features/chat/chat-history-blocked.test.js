/** @vitest-environment happy-dom */

/**
 * Blocked senders in the recorded and restored history (#1151). The game replaces its whole block list from each
 * `character_blocks_updated` (live-probed: `{"blockedCharacterMap":{"32326":"MillenniumIC3"}}`, then `{}`), and
 * data-manager's copy follows it; these tests change that copy the way its handler does. The public record is shared
 * by every character on the account, and each blocks different players.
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
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            wsHandlers[event] = handler;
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

import chatHistoryExtender from './chat-history-extender.js';
import chatHistoryPersistence, { publicRecordKey } from './chat-history-persistence.js';
import { parseWireTime } from './chat-wire-line.js';

/** Trade's own record: each public channel has one. */
const TRADE_KEY = publicRecordKey('/chat_channel_types/trade');

const TRADE_CHAN = '/chat_channel_types/trade';
const TRADE = `tab2:ch:${TRADE_CHAN}`;

// The entry below is copied from a live test-server `init_character_data` (2026-11-28).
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

/** A trade line of the shape above, `minutes` after it. */
const tradeAt = (id, minutes, m = `wts item ${id}`, sName = 'Seller') => ({
    id,
    chan: TRADE_CHAN,
    t: new Date(parseWireTime(TRADE_ENTRY.t) + minutes * 60000 + 253).toISOString(),
    cId: 40000 + (Number(id) % 1000),
    sName,
    m,
});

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
const wireIds = (key, tabKey) => wireOf(key, tabKey).map((entry) => entry.id);
const bufferLines = (container) => [
    ...container.querySelectorAll('.mwi-history-buffer > [class*="ChatMessage_chatMessage"]'),
];

async function startSession(data = loginData()) {
    dm.data = data;
    chatHistoryExtender.initialize();
    await settle();
}

/** One stored data line, as the record writes it. */
const stored = (line) => ({
    id: String(line.id),
    chan: TRADE_CHAN,
    t: line.t,
    cId: line.cId,
    sName: line.sName,
    m: line.m,
    sys: false,
    links: '',
    meta: '',
});

describe('blocked senders', () => {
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

    const from = (id, minutes, sName, cId) => ({ ...tradeAt(id, minutes, `from ${sName} ${id}`, sName), cId });

    test('a player blocked mid-session is no longer recorded, and recorded again once unblocked', async () => {
        await startSession(loginData({ chatHistoryByChannelMap: { trade: [] } }));
        wsHandlers.chat_message_received({ message: from(1, 1, 'Pest', 777) });

        // data-manager's copy follows `character_blocks_updated`: a full replacement each time
        dm.data.blockedCharacterMap = { 777: 'Pest' };
        wsHandlers.chat_message_received({ message: from(2, 2, 'Pest', 777) });
        wsHandlers.chat_message_received({ message: from(3, 3, 'Friend', 800) });
        // By name as well as id, any case: a line that names the blocked player under another id
        wsHandlers.chat_message_received({ message: from(4, 4, 'PEST', 778) });

        dm.data.blockedCharacterMap = {};
        wsHandlers.chat_message_received({ message: from(5, 5, 'Pest', 777) });
        await chatHistoryPersistence.flush(true);

        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['1', '3', '5']);
    });

    test('the backlog of a later login is judged by that login, not an earlier block list', async () => {
        await startSession(loginData({ blockedCharacterMap: { 777: 'Pest' } }));
        wsHandlers.init_character_data(
            loginData({
                blockedCharacterMap: {},
                chatHistoryByChannelMap: { trade: [from(10, 1, 'Pest', 777)] },
            })
        );
        await chatHistoryPersistence.flush(true);

        expect(wireIds(TRADE_KEY, TRADE)).toEqual(['10']);
    });

    describe('a shared public tab restored by two characters', () => {
        const pestWire = from(20, -30, 'Pest', 777);
        const friendWire = from(21, -20, 'Friend', 800);
        const pestMarkup = rendered(from(22, -10, 'Pest', 777)).outerHTML;
        const friendMarkup = rendered(from(23, -5, 'Friend', 800)).outerHTML;
        const seed = () => {
            db.settings[TRADE_KEY] = {
                v: 1,
                savedAt: 1,
                tabs: { [TRADE]: [pestMarkup, friendMarkup] },
                wire: { [TRADE]: [stored(pestWire), stored(friendWire)] },
                live: {},
            };
        };
        const shown = (container) => bufferLines(container).map((el) => el.textContent);

        test('each draws what it does not block, and nothing stored is lost', async () => {
            seed();
            // Character 101 blocks Pest
            let container = mountTrade([]);
            await startSession(loginData({ blockedCharacterMap: { 777: 'Pest' } }));
            expect(shown(container).join('|')).not.toContain('Pest');
            expect(shown(container).join('|')).toContain('from Friend 21');
            expect(shown(container).join('|')).toContain('from Friend 23');
            await chatHistoryPersistence.flush(true);
            const record = JSON.stringify(db.settings[TRADE_KEY]);
            expect(record).toContain('from Pest 20');
            expect(record).toContain('from Pest 22');

            // Character 202, on the same record, blocks nobody
            await chatHistoryExtender.disable();
            await settle();
            dm.current = '202';
            container = mountTrade([]);
            await startSession(loginData({ character: { id: '202' }, blockedCharacterMap: {} }));
            const all = shown(container).join('|');
            for (const text of ['from Pest 20', 'from Friend 21', 'from Pest 22', 'from Friend 23']) {
                expect(all).toContain(text);
            }
        });

        test('a block made after the login is applied by the next restore', async () => {
            seed();
            const container = mountTrade([]);
            await startSession(loginData({ blockedCharacterMap: {} }));
            expect(shown(container).join('|')).toContain('from Pest 20');

            dm.data.blockedCharacterMap = { 777: 'Pest' };
            // The tab is drawn again (a tab switch, a refill)
            for (const el of bufferLines(container)) el.remove();
            await chatHistoryExtender.activeHandlers.values().next().value.restore(TRADE);
            expect(shown(container).join('|')).not.toContain('Pest');
            expect(shown(container).join('|')).toContain('from Friend 21');
        });

        test('an empty or absent block list draws everything', async () => {
            seed();
            const container = mountTrade([]);
            await startSession(loginData({ blockedCharacterMap: undefined }));
            expect(bufferLines(container)).toHaveLength(4);
        });
    });
});

// One game tab: it writes every record itself. The writer locks are tested in chat-history-writer.test.js.
vi.mock('./chat-history-writer.js', async (importOriginal) => ({
    ...(await importOriginal()),
    defaultWriterEnvironment: () => null,
}));
