/** @vitest-environment happy-dom */

/**
 * Whispers recorded from the socket.
 *
 * Every whisper conversation shares one channel and one Whisper tab (the live
 * strip, read 2026-11-30, shows a `Whisper` tab tagged
 * `/chat_channel_types/whisper`). The message names both ends: probed on the
 * test server the same day, 30404 (MillenniumTest) whispering 32030
 * (MillenniumTestIC) reached both characters' sockets as {@link PROBE} below.
 * Each game tab records it for its own character only, in that character's own
 * record.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn(() => true), getSettingValue: vi.fn(() => undefined) },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn(() => () => {}),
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

const db = vi.hoisted(() => ({ settings: {} }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGetMany: async function (keys, store) {
            const reads = await Promise.all(keys.map((key) => this.tryGet(key, store)));
            return new Map(keys.map((key, i) => [key, reads[i]]));
        },
        tryGet: vi.fn(async (key, store) => {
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

const dm = vi.hoisted(() => ({ current: '30404', data: null, blocked: {} }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => dm.current,
        get characterData() {
            return dm.data;
        },
        getIsCharacterSwitching: () => false,
        isFromActiveSocket: () => true,
        getBlockedCharacterMap: () => dm.blocked,
        getItemDetails: () => null,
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
vi.mock('./chat-history-writer.js', async (importOriginal) => ({
    ...(await importOriginal()),
    defaultWriterEnvironment: () => null,
}));

import chatHistoryExtender from './chat-history-extender.js';
import chatHistoryPersistence from './chat-history-persistence.js';
import { parseWireTime, sameDrawnSender, wireEntryFrom, wireLineFrom } from './chat-wire-line.js';

const BASE = 'toolasha_local_chatHistory';
const ownKey = (id) => `${BASE}_${id}`;
const WHISPER_CHAN = '/chat_channel_types/whisper';
/** The one Whisper tab every conversation shares, as the mention tracker tags it (read live 2026-11-30). */
const WHISPER = `tab2:ch:${WHISPER_CHAN}`;

/** The live probe of 2026-11-30, as both characters' sockets received it. */
const PROBE = {
    id: 2663090,
    chan: WHISPER_CHAN,
    t: '2026-11-30T20:11:14.005196999Z',
    cId: 30404,
    specIcon: '/chat_icons/holy_supporter',
    icon: '/chat_icons/salamander',
    color: '/name_colors/coral',
    sName: 'MillenniumTest',
    rId: 32030,
    rName: 'MillenniumTestIC',
    m: 'toolasha whisper probe',
};

const settle = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => globalThis.setImmediate(resolve));
};

const wireOf = (key, tabKey) => db.settings[key]?.wire?.[tabKey] || [];
const tabsOf = (key, tabKey) => db.settings[key]?.tabs?.[tabKey] || [];
const bufferLines = (container) => [
    ...container.querySelectorAll('.mwi-history-buffer > [class*="ChatMessage_chatMessage"]'),
];

/** The game's stamp for a time, `[M/D h:mm:ss AM] `, in local time. */
function gameStamp(t) {
    const date = new Date(parseWireTime(t));
    const hours = date.getHours();
    const pad = (n) => String(n).padStart(2, '0');
    const h12 = hours % 12 === 0 ? 12 : hours % 12;
    return `[${date.getMonth() + 1}/${date.getDate()} ${h12}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${
        hours < 12 ? 'AM' : 'PM'
    }] `;
}

/** A whisper as the game renders it. */
function rendered({ t, sName, m }) {
    const el = document.createElement('div');
    el.className = 'ChatMessage_chatMessage__xyz';
    el.innerHTML =
        `<span class="ChatMessage_timestamp__q1">${gameStamp(t)}</span>` +
        '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
        '<div class="CharacterName_characterName__2FqyZ">' +
        `<div class="CharacterName_name__1amXp"><span>${sName}</span></div></div></span>` +
        `<span>: ${m}</span>`;
    return el;
}

/**
 * A whisper this character sent, as the game draws it (read live 2026-11-30): the recipient where the sender
 * would be, in a `ChatMessage_name ChatMessage_sentWhisper` span with no icons. `word` is the client's own
 * word for "to"; a Chinese client draws a different one.
 */
function renderedSent({ t, rName, m }, word = 'to') {
    const el = document.createElement('div');
    el.className = 'ChatMessage_chatMessage__xyz ChatMessage_sentWhisper__w1';
    el.innerHTML =
        `<span class="ChatMessage_timestamp__q1">${gameStamp(t)}</span>` +
        `<span class="ChatMessage_name__1UZ8t ChatMessage_sentWhisper__w1 ChatMessage_clickable__3Nt2s">${word} ${rName}</span>` +
        `<span>: ${m}</span>`;
    return el;
}

/** The Whisper tab open, as the live strip shows it, its pane holding `lines`. */
function mountWhisper(lines = []) {
    document.body.innerHTML =
        '<div id="root"><div class="Chat_tabsComponentContainer__x">' +
        `<button role="tab" aria-selected="false" data-mention-channel="/chat_channel_types/general">Global</button>` +
        `<button role="tab" aria-selected="true" data-mention-channel="${WHISPER_CHAN}">Whisper</button>` +
        '</div><div class="ChatHistory_chatHistory__abc"></div></div>';
    const container = document.querySelector('.ChatHistory_chatHistory__abc');
    for (const line of lines) container.appendChild(line);
    return container;
}

async function startSession(characterId) {
    dm.current = characterId;
    dm.data = { character: { id: characterId }, guildCharacterMap: {}, blockedCharacterMap: {} };
    chatHistoryExtender.initialize();
    await settle();
}

async function endSession() {
    await chatHistoryExtender.disable();
    await settle();
}

beforeEach(() => {
    db.settings = {};
    dm.blocked = {};
    document.body.innerHTML = '<div id="root"></div>';
});

afterEach(async () => {
    await endSession();
    document.body.innerHTML = '';
});

describe('whispers from the socket', () => {
    test('sent and received, each character keeps it in its own record’s Whisper tab', async () => {
        await startSession('30404');
        wsHandlers.chat_message_received({ message: PROBE });
        await chatHistoryPersistence.flush(true);
        await endSession();

        await startSession('32030');
        wsHandlers.chat_message_received({ message: PROBE });
        await chatHistoryPersistence.flush(true);

        for (const id of ['30404', '32030']) {
            const kept = wireOf(ownKey(id), WHISPER);
            expect(kept.map((entry) => entry.id)).toEqual(['2663090']);
            expect(kept[0]).toMatchObject({ rId: 32030, rName: 'MillenniumTestIC', sName: 'MillenniumTest' });
            expect(Object.keys(db.settings[ownKey(id)].wire)).toEqual([WHISPER]);
        }
        // Nowhere else: no shared record, no other character's.
        for (const [key, record] of Object.entries(db.settings)) {
            if (key === ownKey('30404') || key === ownKey('32030')) continue;
            expect(JSON.stringify(record)).not.toContain('2663090');
        }
    });

    test('a whisper neither end of which is this character is refused', async () => {
        await startSession('77777');
        wsHandlers.chat_message_received({ message: PROBE });
        await chatHistoryPersistence.flush(true);
        expect(JSON.stringify(db.settings)).not.toContain('2663090');
    });

    test('a whisper from a blocked player, or one that arrives deleted, is refused', async () => {
        await startSession('32030');
        dm.blocked = { 30404: 'MillenniumTest' };
        wsHandlers.chat_message_received({ message: PROBE });
        dm.blocked = {};
        wsHandlers.chat_message_received({ message: { ...PROBE, id: 2663091, isDeleted: true } });
        await chatHistoryPersistence.flush(true);
        expect(JSON.stringify(db.settings)).not.toContain('266309');
    });

    test('a whisper without its recipient (an older shape) is refused', async () => {
        await startSession('30404');
        const { rId: _rId, rName: _rName, ...bare } = PROBE;
        wsHandlers.chat_message_received({ message: bare });
        await chatHistoryPersistence.flush(true);
        expect(JSON.stringify(db.settings)).not.toContain('2663090');
    });

    test('a whisper rendered in the open Whisper tab and its socket copy are one line', async () => {
        const container = mountWhisper();
        await startSession('32030');
        wsHandlers.chat_message_received({ message: PROBE });
        container.appendChild(rendered(PROBE));
        await settle();
        await chatHistoryPersistence.flush(true);
        // Kept as the rendered markup (an older build reads no whisper data line), carrying the id.
        expect(wireOf(ownKey('32030'), WHISPER)).toEqual([]);
        expect(tabsOf(ownKey('32030'), WHISPER)).toHaveLength(1);
        expect(tabsOf(ownKey('32030'), WHISPER)[0]).toContain('data-mwi-msg-id="2663090"');
    });

    test.each([['to'], ['发送给']])(
        'a whisper this character sent with the Whisper tab open is one saved and one restored line (%s)',
        async (word) => {
            const container = mountWhisper();
            await startSession('30404');
            wsHandlers.chat_message_received({ message: PROBE });
            container.appendChild(renderedSent(PROBE, word));
            await settle();
            await chatHistoryPersistence.flush(true);
            // The rendered markup carries the id and the data line is gone: one line saved, not two.
            expect(wireOf(ownKey('30404'), WHISPER)).toEqual([]);
            expect(tabsOf(ownKey('30404'), WHISPER)).toHaveLength(1);
            expect(tabsOf(ownKey('30404'), WHISPER)[0]).toContain('data-mwi-msg-id="2663090"');
            await endSession();

            const reopened = mountWhisper();
            await startSession('30404');
            expect(bufferLines(reopened)).toHaveLength(1);
        }
    );

    test('a data line for a sent whisper never pairs with a line drawn for another recipient or sender', async () => {
        const container = mountWhisper();
        await startSession('30404');
        wsHandlers.chat_message_received({ message: PROBE });
        container.appendChild(renderedSent({ ...PROBE, rName: 'SomeoneElse' }));
        container.appendChild(rendered({ ...PROBE, sName: 'MillenniumTest' }));
        await settle();
        await chatHistoryPersistence.flush(true);
        const ids = tabsOf(ownKey('30404'), WHISPER).filter((html) => html.includes('data-mwi-msg-id'));
        expect(ids).toEqual([]);
    });

    test('a restored data line is drawn as the game draws it: chat icons, name color, hashed classes', async () => {
        await startSession('32030');
        wsHandlers.chat_message_received({ message: PROBE });
        await chatHistoryPersistence.flush(true);
        // Kept as the game's hrids, nothing more.
        expect(wireOf(ownKey('32030'), WHISPER)[0]).toMatchObject({
            specIcon: '/chat_icons/holy_supporter',
            icon: '/chat_icons/salamander',
            color: '/name_colors/coral',
        });
        await endSession();

        const container = mountWhisper();
        // Elsewhere on the page, a line the game drew, carrying its hashed classes and the icon sprite (live shapes).
        document
            .getElementById('root')
            .insertAdjacentHTML(
                'beforeend',
                '<div class="ChatMessage_chatMessage__2wev4"><span class="ChatMessage_timestamp__1iRZO"></span>' +
                    '<span class="ChatMessage_name__1W9tB ChatMessage_clickable__58ej2">' +
                    '<div class="CharacterName_characterName__2FqyZ"><div class="CharacterName_chatIcon__22lxV">' +
                    '<svg class="Icon_icon__2LtL_"><use href="/static/media/chat_icons_sprite.5a021815.svg#crimson_supporter"></use></svg>' +
                    '</div><div class="CharacterName_name__1amXp CharacterName_coral__2HCZw"><span>Someone</span></div></div></span></div>'
            );
        await startSession('32030');
        const [drawn] = bufferLines(container);
        expect(drawn.className).toContain('ChatMessage_chatMessage__2wev4');
        const icons = [...drawn.querySelectorAll('[class*="CharacterName_chatIcon__22lxV"] use')];
        expect(icons.map((use) => use.getAttribute('href'))).toEqual([
            '/static/media/chat_icons_sprite.5a021815.svg#holy_supporter',
            '/static/media/chat_icons_sprite.5a021815.svg#salamander',
        ]);
        const name = drawn.querySelector('[class*="CharacterName_name"]');
        expect(name.className).toContain('CharacterName_coral__2HCZw');
        expect(name.className).toContain('CharacterName_name__1amXp');
        expect(name.textContent).toBe('MillenniumTest');
    });

    test('a restored whisper this character sent reads "to <recipient>", as the game draws it', async () => {
        await startSession('30404');
        wsHandlers.chat_message_received({ message: PROBE });
        await chatHistoryPersistence.flush(true);
        await endSession();

        const container = mountWhisper();
        await startSession('30404');
        const [drawn] = bufferLines(container);
        expect(drawn.className).toContain('ChatMessage_sentWhisper');
        const name = drawn.querySelector('[class*="ChatMessage_name"]');
        expect(name.textContent).toBe('to MillenniumTestIC');
        expect(name.className).toContain('ChatMessage_sentWhisper');
        // No icons on a sent whisper; the link opens the recipient.
        expect(drawn.querySelector('[class*="CharacterName_chatIcon"]')).toBe(null);
        expect(name.dataset.mwiRestoredSender).toBe('MillenniumTestIC');
        expect(drawn.textContent).toContain('toolasha whisper probe');
    });

    test('a line without them keeps the data line it always had', () => {
        const { specIcon: _s, icon: _i, color: _c, ...plain } = { ...PROBE, chan: '/chat_channel_types/trade' };
        expect(wireLineFrom(wireEntryFrom(plain))).not.toMatch(/specIcon|"icon"|color/);
        expect(wireLineFrom(wireEntryFrom({ ...plain, color: 'javascript:x' }))).not.toContain('color');
    });

    test('the Whisper tab draws a whisper recorded while it was closed, once', async () => {
        await startSession('32030');
        wsHandlers.chat_message_received({ message: PROBE });
        await chatHistoryPersistence.flush(true);
        await endSession();

        const container = mountWhisper();
        await startSession('32030');
        expect(bufferLines(container).map((el) => el.textContent)).toEqual([
            expect.stringContaining('toolasha whisper probe'),
        ]);
    });
});

describe('a sent whisper pairs only with its own recipient', () => {
    test('a recipient whose name starts another name does not pair with that other name', () => {
        expect(sameDrawnSender({ sentTo: 'Ann' }, { sentWhisper: true, sender: 'to Anna' })).toBe(false);
        expect(sameDrawnSender({ sentTo: 'Anna' }, { sentWhisper: true, sender: 'to Ann' })).toBe(false);
        expect(sameDrawnSender({ sentTo: 'nn' }, { sentWhisper: true, sender: 'to Ann' })).toBe(false);
    });

    test('the whole recipient name pairs, whatever word the client draws around it', () => {
        expect(sameDrawnSender({ sentTo: 'Ann' }, { sentWhisper: true, sender: 'to Ann' })).toBe(true);
        expect(sameDrawnSender({ sentTo: 'Ann' }, { sentWhisper: true, sender: '发送给Ann' })).toBe(true);
        expect(sameDrawnSender({ sentTo: 'Ann' }, { sentWhisper: true, sender: 'Ann' })).toBe(true);
    });
});
