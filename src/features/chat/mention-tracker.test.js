/**
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    characterName: 'Millennium44',
    blocked: {},
    wsHandlers: {},
    dmHandlers: {},
    observers: {},
    readyHandlers: [],
    domReady: true,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => game.setting, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterName: () => game.characterName,
        getBlockedCharacterMap: () => game.blocked,
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.wsHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.wsHandlers[event] === handler) delete game.wsHandlers[event];
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, className, callback) => {
            game.observers[className] = callback;
            return () => delete game.observers[className];
        },
        // Mirrors the real DOMObserver.onReady: immediate when already attached (the default),
        // deferred until the readiness-gap test fires it by hand otherwise.
        onReady: (id, callback) => {
            const handler = { id, callback };
            game.readyHandlers.push(handler);
            if (game.domReady) callback();
            return () => {
                game.readyHandlers = game.readyHandlers.filter((h) => h !== handler);
            };
        },
    },
}));
vi.mock('./mention-popup.js', () => ({
    default: { open: vi.fn(), close: vi.fn(), updateIfOpen: vi.fn() },
}));

const mentionTracker = (await import('./mention-tracker.js')).default;
const mentionPopup = (await import('./mention-popup.js')).default;

function chatMessage(overrides = {}) {
    return {
        message: { sName: 'Someone', m: 'hello', chan: '/chat_channel_types/general', t: 1000, ...overrides },
    };
}

describe('mention tracker — detection', () => {
    beforeEach(async () => {
        game.setting = true;
        game.characterName = 'Millennium44';
        game.blocked = {};
        game.wsHandlers = {};
        game.observers = {};
        mentionTracker.disable();
        document.body.innerHTML = '';
        await mentionTracker.initialize();
    });

    test('disabled by setting, initialize does not subscribe', async () => {
        mentionTracker.disable();
        game.setting = false;
        await mentionTracker.initialize();

        expect(game.wsHandlers.chat_message_received).toBeUndefined();
    });

    test('without a character name yet, initialize leaves itself uninitialized for a later retry', async () => {
        mentionTracker.disable();
        game.characterName = null;
        await mentionTracker.initialize();

        expect(mentionTracker.initialized).toBe(false);
        expect(game.wsHandlers.chat_message_received).toBeUndefined();
    });

    test('a message with an @name mention is recorded', () => {
        game.wsHandlers.chat_message_received(chatMessage({ m: 'hey @Millennium44 check this out' }));

        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toHaveLength(1);
    });

    test('the match is case-insensitive', () => {
        game.wsHandlers.chat_message_received(chatMessage({ m: '@MILLENNIUM44 hi' }));

        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toHaveLength(1);
    });

    test('a name that is a prefix of another word is not a mention', () => {
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44Junior said hi' }));

        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toBeUndefined();
    });

    test("the player's own line naming themselves is not a mention, by name in any case or by id", () => {
        game.wsHandlers.chat_message_received(chatMessage({ sName: 'Millennium44', m: 'note to self @Millennium44' }));
        game.wsHandlers.chat_message_received(chatMessage({ sName: 'MILLENNIUM44', m: '@Millennium44 again' }));
        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toBeUndefined();

        // Somebody else, whose name merely contains it, still counts
        game.wsHandlers.chat_message_received(chatMessage({ sName: 'Millennium44Fan', m: '@Millennium44 hi' }));
        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toHaveLength(1);
    });

    test("a blocked player's @mention is not counted, by id or by name in any case", () => {
        game.blocked = { 4711: 'Griefer' };

        game.wsHandlers.chat_message_received(chatMessage({ sName: 'Renamed', cId: 4711, m: '@Millennium44 hi' }));
        game.wsHandlers.chat_message_received(chatMessage({ sName: 'GRIEFER', m: '@Millennium44 hi' }));
        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toBeUndefined();

        // A name that merely contains a blocked name is another player
        game.wsHandlers.chat_message_received(chatMessage({ sName: 'GrieferFan', cId: 99, m: '@Millennium44 hi' }));
        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toHaveLength(1);
    });

    test("a mention arriving while that channel's popup is open is shown in it", () => {
        mentionPopup.updateIfOpen.mockClear();

        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44 first', id: 'a' }));
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44 second', id: 'b' }));

        expect(mentionPopup.updateIfOpen).toHaveBeenLastCalledWith(
            '/chat_channel_types/general',
            [expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'b' })],
            'General'
        );
    });

    test('a message with no mention is not recorded', () => {
        game.wsHandlers.chat_message_received(chatMessage({ m: 'just chatting' }));

        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toBeUndefined();
    });

    test('a system message never counts as a mention, even with @name text', () => {
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', isSystemMessage: true }));

        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toBeUndefined();
    });

    test('a message with no sender name is ignored', () => {
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', sName: undefined }));

        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toBeUndefined();
    });

    test('a null message payload does not throw', () => {
        expect(() => game.wsHandlers.chat_message_received({})).not.toThrow();
    });

    test('the matcher is built once and reused across messages', () => {
        const pattern = mentionTracker.mentionPattern;
        expect(pattern).toBeInstanceOf(RegExp);
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44 hi' }));
        game.wsHandlers.chat_message_received(chatMessage({ m: 'nothing' }));
        expect(mentionTracker.mentionPattern).toBe(pattern);
    });

    test('a character switch rebuilds the matcher for the new name', () => {
        game.characterName = 'Gold999';
        game.dmHandlers.character_switched({});
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Gold999 hi' }));
        expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toHaveLength(1);
        game.wsHandlers.chat_message_received(
            chatMessage({ m: '@Millennium44 hi', chan: '/chat_channel_types/party' })
        );
        expect(mentionTracker.mentionLog.get('/chat_channel_types/party')).toBeUndefined();
    });

    test('a character name with regex metacharacters is escaped safely', () => {
        mentionTracker.disable();
        game.characterName = 'A.B+C';
        return mentionTracker.initialize().then(() => {
            game.wsHandlers.chat_message_received(chatMessage({ m: '@A.B+C hi' }));
            expect(mentionTracker.mentionLog.get('/chat_channel_types/general')).toHaveLength(1);

            // A literal-dot match should not accidentally match "AxB+C" (dot as wildcard)
            game.wsHandlers.chat_message_received(chatMessage({ m: '@AxB+C hi', chan: '/chat_channel_types/party' }));
            expect(mentionTracker.mentionLog.get('/chat_channel_types/party')).toBeUndefined();
        });
    });

    test('mentions in different channels are tracked separately', () => {
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44 a', chan: '/chat_channel_types/party' }));
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44 b', chan: '/chat_channel_types/guild' }));

        expect(mentionTracker.mentionLog.get('/chat_channel_types/party')).toHaveLength(1);
        expect(mentionTracker.mentionLog.get('/chat_channel_types/guild')).toHaveLength(1);
    });
});

describe('mention tracker — tabs and badges', () => {
    function buildTabs(names) {
        const container = document.createElement('div');
        container.className = 'Chat_tabsComponentContainer__3ZoKe';
        for (const name of names) {
            const btn = document.createElement('button');
            btn.className = 'MuiButtonBase-root';
            btn.textContent = name;
            container.appendChild(btn);
        }
        document.body.appendChild(container);
        return container;
    }

    beforeEach(async () => {
        game.setting = true;
        game.characterName = 'Millennium44';
        game.wsHandlers = {};
        game.observers = {};
        game.readyHandlers = [];
        game.domReady = true;
        mentionTracker.disable();
        document.body.innerHTML = '';
        await mentionTracker.initialize();
    });

    test('tabs mounted before the shared observer is ready get their badges at readiness', async () => {
        mentionTracker.disable();
        game.domReady = false;
        const container = buildTabs(['Party']);

        await mentionTracker.initialize();
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: '/chat_channel_types/party' }));
        expect(container.querySelector('.mwi-mention-badge')).toBeNull();

        game.readyHandlers.forEach((h) => h.callback());
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: '/chat_channel_types/party' }));
        expect(container.querySelector('.mwi-mention-badge')).not.toBeNull();
    });

    test('a mention adds a numeric badge to the matching tab', () => {
        const container = buildTabs(['Party', 'Guild']);
        game.observers['Chat_tabsComponentContainer'](container);

        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: '/chat_channel_types/party' }));

        const partyBtn = container.querySelector('[data-mention-channel="/chat_channel_types/party"]');
        expect(partyBtn.querySelector('.mwi-mention-badge').textContent).toBe('1');
    });

    test('a trailing unread-count digit on the tab name does not block channel matching', () => {
        const container = buildTabs(['General2']);
        game.observers['Chat_tabsComponentContainer'](container);

        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: '/chat_channel_types/general' }));

        const btn = container.querySelector('button');
        expect(btn.dataset.mentionChannel).toBe('/chat_channel_types/general');
    });

    test('an unrecognized tab name gets no channel and no badge', () => {
        const container = buildTabs(['SomeRandomTab']);
        game.observers['Chat_tabsComponentContainer'](container);

        const btn = container.querySelector('button');
        expect(btn.dataset.mentionChannel).toBeUndefined();
    });

    test('a count above 99 displays as "99+"', () => {
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);

        for (let i = 0; i < 105; i++) {
            game.wsHandlers.chat_message_received(
                chatMessage({ m: '@Millennium44', chan: '/chat_channel_types/party' })
            );
        }

        expect(container.querySelector('.mwi-mention-badge').textContent).toBe('99+');
    });

    test('clicking the tab clears its mentions and removes the badge', () => {
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: '/chat_channel_types/party' }));

        const btn = container.querySelector('button');
        btn.click();

        expect(mentionTracker.mentionLog.get('/chat_channel_types/party')).toHaveLength(0);
        expect(btn.querySelector('.mwi-mention-badge')).toBeNull();
    });

    test('clicking a second badge over an open popup clears the first channel', async () => {
        const { default: popup } = await vi.importActual('./mention-popup.js');
        mentionPopup.open.mockImplementation((...args) => popup.open(...args));
        const container = buildTabs(['Party', 'Guild']);
        game.observers['Chat_tabsComponentContainer'](container);
        const party = '/chat_channel_types/party';
        const guild = '/chat_channel_types/guild';
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: party }));
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: guild }));
        const badge = (chan) => container.querySelector(`[data-mention-channel="${chan}"] .mwi-mention-badge`);

        badge(party).click();
        badge(guild).click();

        expect(mentionTracker.mentionLog.get(party)).toHaveLength(0);
        expect(badge(party)).toBeNull();
        expect(mentionTracker.mentionLog.get(guild)).toHaveLength(1);
        popup.close();
        mentionPopup.open.mockReset();
    });

    test('clearMentions on a channel with no log entry is a no-op', () => {
        expect(() => mentionTracker.clearMentions('/chat_channel_types/nonexistent')).not.toThrow();
    });

    test('disable removes every badge and clears the log', () => {
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);
        game.wsHandlers.chat_message_received(chatMessage({ m: '@Millennium44', chan: '/chat_channel_types/party' }));

        mentionTracker.disable();

        expect(document.querySelector('.mwi-mention-badge')).toBeNull();
        expect(mentionTracker.mentionLog.size).toBe(0);
    });
});

describe('mention tracker — chat_message_updated (deletion)', () => {
    function buildTabs(names) {
        const container = document.createElement('div');
        container.className = 'Chat_tabsComponentContainer__3ZoKe';
        for (const name of names) {
            const btn = document.createElement('button');
            btn.className = 'MuiButtonBase-root';
            btn.textContent = name;
            container.appendChild(btn);
        }
        document.body.appendChild(container);
        return container;
    }

    beforeEach(async () => {
        game.setting = true;
        game.characterName = 'Millennium44';
        game.wsHandlers = {};
        game.observers = {};
        game.readyHandlers = [];
        game.domReady = true;
        mentionTracker.disable();
        document.body.innerHTML = '';
        await mentionTracker.initialize();
    });

    test('registers and unregisters chat_message_updated alongside chat_message_received', async () => {
        expect(game.wsHandlers.chat_message_updated).toBeTypeOf('function');
        mentionTracker.disable();
        expect(game.wsHandlers.chat_message_updated).toBeUndefined();
    });

    test('a deletion drops the matching mention and its badge count', () => {
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);
        game.wsHandlers.chat_message_received(
            chatMessage({ m: '@Millennium44 hi', chan: '/chat_channel_types/party', id: 'msg-1' })
        );
        const btn = container.querySelector('button');
        expect(btn.querySelector('.mwi-mention-badge').textContent).toBe('1');

        game.wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/party', isDeleted: true },
        });

        expect(mentionTracker.mentionLog.get('/chat_channel_types/party')).toHaveLength(0);
        expect(btn.querySelector('.mwi-mention-badge')).toBeNull();
    });

    test('a deletion tells an open popup for that channel to refresh, not just the badge', () => {
        mentionPopup.updateIfOpen.mockClear();
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);
        game.wsHandlers.chat_message_received(
            chatMessage({ m: '@Millennium44 hi', chan: '/chat_channel_types/party', id: 'msg-1' })
        );

        game.wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/party', isDeleted: true },
        });

        expect(mentionPopup.updateIfOpen).toHaveBeenCalledWith('/chat_channel_types/party', [], 'Party');
    });

    test('a deletion of an id with no logged mention is a no-op', () => {
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);
        game.wsHandlers.chat_message_received(
            chatMessage({ m: '@Millennium44 hi', chan: '/chat_channel_types/party', id: 'msg-1' })
        );

        expect(() =>
            game.wsHandlers.chat_message_updated({
                message: { id: 'msg-nonexistent', chan: '/chat_channel_types/party', isDeleted: true },
            })
        ).not.toThrow();
        expect(mentionTracker.mentionLog.get('/chat_channel_types/party')).toHaveLength(1);
    });

    test('an undelete restores nothing — the log entry is already gone', () => {
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);
        game.wsHandlers.chat_message_received(
            chatMessage({ m: '@Millennium44 hi', chan: '/chat_channel_types/party', id: 'msg-1' })
        );
        game.wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/party', isDeleted: true },
        });

        expect(() =>
            game.wsHandlers.chat_message_updated({
                message: { id: 'msg-1', chan: '/chat_channel_types/party', isDeleted: false },
            })
        ).not.toThrow();
        expect(mentionTracker.mentionLog.get('/chat_channel_types/party')).toHaveLength(0);
    });

    test('a message that arrives already deleted is never logged as a mention', () => {
        const container = buildTabs(['Party']);
        game.observers['Chat_tabsComponentContainer'](container);
        game.wsHandlers.chat_message_received(
            chatMessage({ m: '@Millennium44 hi', chan: '/chat_channel_types/party', id: 'msg-1', isDeleted: true })
        );

        expect(mentionTracker.mentionLog.get('/chat_channel_types/party') || []).toHaveLength(0);
        expect(container.querySelector('.mwi-mention-badge')).toBeNull();
    });

    test('malformed chat_message_updated payloads are ignored, not thrown', () => {
        expect(() => game.wsHandlers.chat_message_updated({})).not.toThrow();
        expect(() => game.wsHandlers.chat_message_updated({ message: {} })).not.toThrow();
        expect(() => game.wsHandlers.chat_message_updated({ message: { isDeleted: true } })).not.toThrow();
    });
});

describe('channel ids match the game', () => {
    // `chatChannelTypeDetailMap` as the game sent it on 2026-12-22: channel → its tab text
    test.each([
        ['beginner', 'Beginner'],
        ['chinese', '中文'],
        ['english', 'English'],
        ['french', 'Français'],
        ['general', 'Global'],
        ['german', 'Deutsch'],
        ['guild', 'Guild'],
        ['ironcow', 'Ironcow'],
        ['japanese', '日本語'],
        ['korean', '한국어'],
        ['moderator', 'Mod'],
        ['party', 'Party'],
        ['portuguese', 'Português'],
        ['recruit', 'Recruit'],
        ['russian', 'Русский'],
        ['spanish', 'Español'],
        ['trade', 'Trade'],
        ['vietnamese', 'Tiếng Việt'],
        ['whisper', 'Whisper'],
    ])('%s is found by its tab and named in the popup', (type, tabName) => {
        const channel = `/chat_channel_types/${type}`;
        expect(mentionTracker.getChannelFromTabName(`${tabName}2`)).toBe(channel);
        expect(mentionTracker.getChannelDisplayName(channel)).not.toContain('/');
    });

    test('Global and Mod tabs map to the real general and moderator channel types', () => {
        expect(mentionTracker.getChannelFromTabName('Global')).toBe('/chat_channel_types/general');
        expect(mentionTracker.getChannelFromTabName('Mod')).toBe('/chat_channel_types/moderator');
        expect(mentionTracker.getChannelFromTabName('General')).toBe('/chat_channel_types/general');
    });

    test('Moderator and the language rooms map by tab text, and the popup names general and moderator', () => {
        expect(mentionTracker.getChannelFromTabName('Moderator2')).toBe('/chat_channel_types/moderator');
        const rooms = {
            English: 'english',
            Русский: 'russian',
            中文: 'chinese',
            한국어: 'korean',
            日本語: 'japanese',
            Português: 'portuguese',
            Español: 'spanish',
            Français: 'french',
            Deutsch: 'german',
            'Tiếng Việt': 'vietnamese',
        };
        for (const [label, name] of Object.entries(rooms)) {
            expect(mentionTracker.getChannelFromTabName(label)).toBe(`/chat_channel_types/${name}`);
        }
        expect(mentionTracker.getChannelDisplayName('/chat_channel_types/general')).toBe('General');
        expect(mentionTracker.getChannelDisplayName('/chat_channel_types/moderator')).toBe('Moderator');
    });
});
