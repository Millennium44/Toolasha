/** @vitest-environment happy-dom */

/**
 * The chat features beside TrialMaxxing 5.0.0, which adds a clone of the Guild tab, a second chat list, and
 * buttons on the game's lines. The DOM below is the shape that script builds; see `chat-other-scripts.js`.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn(() => true), getSettingValue: vi.fn(() => undefined) },
}));
const watchers = vi.hoisted(() => ({}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn((name, cls, callback) => {
            watchers[name] = callback;
            return () => delete watchers[name];
        }),
        onReady: vi.fn((name, callback) => {
            callback();
            return () => {};
        }),
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, store, fallback = null) => fallback),
        tryGet: vi.fn(async () => ({ found: false, value: null })),
        tryGetMany: vi.fn(async (keys) => new Map(keys.map((key) => [key, { found: false, value: null }]))),
        set: vi.fn(async () => true),
        update: vi.fn(async (key, mutate) => ({ written: true, value: mutate(undefined, false) })),
        isQuotaExceeded: vi.fn(() => false),
        onBeforeTeardown: vi.fn(() => () => {}),
    },
}));
vi.mock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_101` }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => '101',
        getCurrentCharacterName: () => 'Me',
        getItemDetails: () => null,
        on: vi.fn(),
        off: vi.fn(),
    },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('./mention-popup.js', () => ({ default: { open: vi.fn(), close: vi.fn(), updateIfOpen: vi.fn() } }));

import { registerEscapeClose } from '../../utils/panel-escape.js';
import chatHistoryExtender, { chatTabKey } from './chat-history-extender.js';
import chatHistoryPersistence, {
    messageIdentity,
    parseStoredMessage,
    serializeMessage,
} from './chat-history-persistence.js';
import mentionTracker from './mention-tracker.js';
import webSocketHook from '../../core/websocket.js';

const GUILD = 'tab2:ch:/chat_channel_types/guild';
const PARTY = 'tab2:ch:/chat_channel_types/party';
const WHISPER = 'tab2:ch:/chat_channel_types/whisper';
const KEYS = { Guild: GUILD, Party: PARTY, Whisper: WHISPER };

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const $ = (selector) => document.querySelector(selector);
const tabNamed = (name) => [...document.querySelectorAll('button:not(.tm-gn-tab)')].find((b) => b.dataset.tab === name);
const gameList = () => $('[class*="ChatHistory_chatHistory"]:not(.tm-gn-history)');
const buffered = () => gameList().querySelector('.mwi-history-buffer')?.textContent ?? '';

function line(text, sender = 'Ann') {
    const el = document.createElement('div');
    el.className = 'ChatMessage_chatMessage__2wev4';
    el.innerHTML =
        '<span class="ChatMessage_timestamp__1iRZO">[12/27 9:00:00 PM] </span>' +
        '<span class="ChatMessage_name__1W9tB ChatMessage_clickable__58ej2">' +
        `<div class="CharacterName_name__1amXp" data-name="${sender}"><span>${sender}</span></div></span>` +
        `<span>: ${text}</span>`;
    return el;
}

/** What the other script does to a game line: buttons before the name, a short stamp and a title. */
function decorate(el) {
    const wrap = document.createElement('span');
    wrap.className = 'tm-gm-chat-btns';
    wrap.dataset.tmGmSig = 'x|Ann';
    wrap.innerHTML =
        '<button type="button" class="tm-gm-profilebtn" data-tm-gm-profile="Ann" title="View loadout">' +
        '<svg role="img" aria-label="profile"><use href="/misc.svg#loadout"></use></svg></button>';
    el.querySelector('[class*="ChatMessage_name"]').before(wrap);
    const stamp = el.querySelector('[class*="ChatMessage_timestamp"]');
    stamp.dataset.tmTime = '[9:00:00 PM]';
    stamp.title = '12/27 9:00:00 PM';
    return el;
}

/** The game's chat: a tab strip and one list, the open tab's. */
function mountGame(lines = []) {
    const tabs = [
        ['Guild', '/chat_channel_types/guild'],
        ['Party', '/chat_channel_types/party'],
        ['Whisper', '/chat_channel_types/whisper'],
    ];
    document.body.innerHTML =
        '<div class="Chat_chat__a"><div class="Chat_tabsComponentContainer__3ZoKe"><div role="tablist">' +
        tabs
            .map(
                ([name, channel]) =>
                    `<button role="tab" class="MuiButtonBase-root MuiTab-root" data-tab="${name}" ` +
                    `aria-selected="${name === 'Guild'}"${channel ? ` data-mention-channel="${channel}"` : ''}>` +
                    `<span class="MuiBadge-root">${name}</span></button>`
            )
            .join('') +
        '</div></div><div class="TabsComponent_tabPanelsContainer__c"></div></div>';
    mountList(lines);
}

function mountList(lines) {
    $('.TabPanel_tabPanel__d:not(.tm-gn-panel)')?.remove();
    const panel = document.createElement('div');
    panel.className = 'TabPanel_tabPanel__d';
    panel.innerHTML = '<div class="Chat_chatChannel__e"><div class="ChatHistory_chatHistory__f"></div></div>';
    panel.firstChild.firstChild.append(...lines);
    $('[class*="TabsComponent_tabPanelsContainer"]').prepend(panel);
    return panel.firstChild.firstChild;
}

/** The other script's tab and panel, as `buildTab` makes them: a clone of the Guild tab, mounted but not open. */
function mountOther() {
    const guild = tabNamed('Guild');
    const tab = guild.cloneNode(true);
    tab.classList.add('tm-gn-tab');
    tab.setAttribute('aria-selected', 'false');
    tab.querySelector('.MuiBadge-root').firstChild.nodeValue = 'Guild Network';
    guild.after(tab);
    const panel = document.createElement('div');
    panel.className = 'TabPanel_tabPanel__d tm-gn-panel';
    panel.style.display = 'none';
    panel.innerHTML =
        '<div class="Chat_chatChannel__e tm-gn-channel"><div class="ChatHistory_chatHistory__f tm-gn-history"></div></div>';
    $('[class*="TabsComponent_tabPanelsContainer"]').append(panel);
    return tab;
}

/** Opening it hides the game's panel inline; the game's own tab keeps `aria-selected`. */
function openOther() {
    $('.TabPanel_tabPanel__d:not(.tm-gn-panel)').style.display = 'none';
    $('.tm-gn-tab').setAttribute('aria-selected', 'true');
    $('.tm-gn-panel').style.display = '';
}

function closeOther() {
    $('.TabPanel_tabPanel__d:not(.tm-gn-panel)').style.display = '';
    $('.tm-gn-tab').setAttribute('aria-selected', 'false');
    $('.tm-gn-panel').style.display = 'none';
}

/** The game switching its own tab: the old lines go and the new ones arrive, in the same list or a new one. */
function gameSwitch(name, lines, { fresh = false } = {}) {
    for (const button of document.querySelectorAll('button:not(.tm-gn-tab)')) {
        button.setAttribute('aria-selected', String(button.dataset.tab === name));
    }
    if (fresh) {
        const list = mountList(lines);
        watchers.ChatHistoryExtender(list);
        return;
    }
    const list = gameList();
    list.querySelectorAll(':scope > [class*="ChatMessage_chatMessage"]').forEach((el) => el.remove());
    list.append(...lines);
}

let record;
/** Every recorded line's text, by tab key. */
const recorded = (key) => record.mock.calls.filter((call) => call[0] === key).map((call) => call[1]);

beforeEach(() => {
    record = vi.spyOn(chatHistoryPersistence, 'record');
});

afterEach(async () => {
    await chatHistoryExtender.disable();
    mentionTracker.disable();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('saved history with the other chat tab', () => {
    test('mounted but not open: the Guild list is still keyed by channel and recorded', async () => {
        mountGame([line('first')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        expect(chatTabKey(gameList())).toBe(GUILD);

        gameList().append(line('second'));
        await flush();
        expect(recorded(GUILD).join()).toContain('second');

        // Removed again: the same list, still the Guild tab's
        $('.tm-gn-tab').remove();
        $('.tm-gn-panel').remove();
        gameList().append(line('third'));
        await flush();
        expect(chatTabKey(gameList())).toBe(GUILD);
        expect(recorded(GUILD).join()).toContain('third');
    });

    test('open: nothing is keyed or recorded, and its list gets no buffer', async () => {
        mountGame([line('first')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        openOther();
        const theirs = $('.tm-gn-history');
        watchers.ChatHistoryExtender(theirs);
        record.mockClear();

        theirs.append(line('network line'));
        gameList().append(line('arrived underneath'));
        await flush();

        expect(chatTabKey(gameList())).toBeNull();
        expect(chatTabKey(theirs)).toBeNull();
        expect(theirs.querySelector('.mwi-history-buffer')).toBeNull();
        expect(record).not.toHaveBeenCalled();
    });

    test.each([
        ['Guild', false],
        ['Party', false],
        ['Party', true],
        ['Whisper', false],
        ['Whisper', true],
    ])('opened, then back to %s (new list: %s): each tab keeps its own lines', async (name, fresh) => {
        mountGame([line('guild secret')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        openOther();
        // The game's list changes while covered (a day line of theirs, say)
        gameList().append(document.createElement('div'));
        await flush();
        closeOther();
        record.mockClear();

        if (name === 'Guild') gameList().append(line('guild later'));
        else gameSwitch(name, [line(`${name} only`)], { fresh });
        await flush();

        expect(chatTabKey(gameList())).toBe(KEYS[name]);
        if (name === 'Guild') {
            expect(recorded(GUILD).join()).toContain('guild later');
            return;
        }
        expect(recorded(KEYS[name]).join()).toContain(`${name} only`);
        expect(recorded(KEYS[name]).join()).not.toContain('guild secret');
        expect(buffered()).not.toContain('guild secret');
    });

    test('a whisper the game switches to underneath never shows under the next tab', async () => {
        mountGame([line('guild line')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        gameSwitch('Whisper', [line('private words'), line('more private')]);
        await flush();
        // One eviction puts a whisper line in the buffer
        gameList().querySelector(':scope > [class*="ChatMessage_chatMessage"]').remove();
        await flush();
        expect(buffered()).toContain('private words');
        openOther();
        record.mockClear();

        gameSwitch('Party', [line('party line')]);
        await flush();
        closeOther();

        expect(buffered()).not.toContain('private');
        expect(record).not.toHaveBeenCalled();

        gameList().append(line('party next'));
        await flush();
        expect(recorded(PARTY).join()).not.toContain('private');
    });

    /** The measured order: the game selects on mousedown, and their tab closes a microtask after that. */
    const pressUnderneath = async (name, lines, opts) => {
        gameSwitch(name, lines, opts);
        queueMicrotask(closeOther);
        await flush();
        await flush();
    };

    test.each([
        ['Party', false],
        ['Party', true],
        ['Whisper', false],
        ['Whisper', true],
    ])('%s pressed from their tab gets its history back (new list: %s)', async (name, fresh) => {
        mountGame([line('guild line')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        gameSwitch(name, [line(`${name} earlier`)]);
        await flush();
        gameSwitch('Guild', [line('guild line')]);
        await flush();
        openOther();
        record.mockClear();

        await pressUnderneath(name, [line(`${name} newest`)], { fresh });

        expect(buffered()).toContain(`${name} earlier`);
        expect(buffered()).not.toContain('guild line');
        expect(recorded(KEYS[name]).join()).toContain(`${name} newest`);
        expect(recorded(KEYS[name]).join()).not.toContain('guild line');
    });

    test.each([['closed'], ['removed']])('a line evicted underneath is back once their tab is %s', async (how) => {
        mountGame([line('oldest'), line('newer')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        openOther();
        gameList().querySelector(':scope > [class*="ChatMessage_chatMessage"]').remove();
        gameList().append(line('arrived underneath'));
        await flush();
        record.mockClear();

        if (how === 'closed') closeOther();
        else {
            $('.tm-gn-tab').remove();
            $('.tm-gn-panel').remove();
            $('.TabPanel_tabPanel__d').style.display = '';
        }
        await flush();
        await flush();

        expect(buffered()).toContain('oldest');
        expect(buffered()).not.toContain('newer');
        expect(recorded(GUILD).join()).toContain('arrived underneath');
    });

    test('a guild redraw underneath holds the guild record', async () => {
        mountGame([line('old guild 1'), line('old guild 2')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        const hold = vi.spyOn(chatHistoryPersistence, 'beginGuildTransition');
        openOther();

        gameSwitch('Guild', [line('new guild 1'), line('new guild 2')]);
        await flush();

        expect(hold).toHaveBeenCalled();
    });

    test('a guild change not yet drawn: the old lines on screen are not recorded at the close', async () => {
        mountGame([line('old guild line')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        vi.spyOn(chatHistoryPersistence, 'noteGuildRoster').mockReturnValue(true);
        vi.spyOn(chatHistoryPersistence, 'loadGuildRecord').mockResolvedValue();
        openOther();
        const roster = webSocketHook.on.mock.calls.filter(([type]) => type === 'guild_characters_updated').at(-1)[1];
        roster({ guildCharacterMap: {} });
        await flush();
        record.mockClear();

        closeOther();
        await flush();

        expect(record).not.toHaveBeenCalled();
    });

    test('disabled while their tab is open, closing it does nothing', async () => {
        mountGame([line('guild line')]);
        mountOther();
        chatHistoryExtender.initialize();
        await flush();
        openOther();
        gameList().append(line('underneath'));
        await flush();
        const handler = chatHistoryExtender.tabHandlers.get(gameList());
        expect(handler._coverWatch).not.toBeNull();
        await chatHistoryExtender.disable();
        expect(handler._coverWatch).toBeNull();
        record.mockClear();
        const load = vi.spyOn(chatHistoryPersistence, 'load');

        closeOther();
        await flush();

        expect(record).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(gameList().querySelector('.mwi-history-buffer')).toBeNull();
    });

    test('a list mounted while covered restores after the tab closes', async () => {
        mountGame();
        mountOther();
        openOther();
        const load = vi.spyOn(chatHistoryPersistence, 'load');
        chatHistoryExtender.initialize();
        await flush();
        expect(load).not.toHaveBeenCalled();

        closeOther();
        await flush();
        expect(load).toHaveBeenCalled();
    });
});

describe('mention badges', () => {
    test('a clone mounted after our tabs were tagged loses the tag and badge', async () => {
        mountGame();
        await mentionTracker.initialize();
        watchers.MentionTracker($('[class*="Chat_tabsComponentContainer"]'));
        mentionTracker.onChatMessage({
            message: { sName: 'Ann', m: 'hi @Me', chan: '/chat_channel_types/guild', id: 1 },
        });
        const theirs = mountOther();
        expect(theirs.querySelector('.mwi-mention-badge')).not.toBeNull();

        watchers.MentionTrackerOtherTab?.(theirs);

        expect(theirs.dataset.mentionChannel).toBeUndefined();
        expect(theirs.querySelector('.mwi-mention-badge')).toBeNull();
        expect(tabNamed('Guild').querySelector('.mwi-mention-badge')).not.toBeNull();
    });
});

describe('saved lines', () => {
    test('their buttons and short stamp are not stored, and the line stays the same message', () => {
        const stored = serializeMessage(decorate(line('hello')));

        expect(stored).not.toContain('tm-gm');
        expect(stored).not.toContain('data-tm-time');
        expect(stored).not.toContain('title=');
        expect(messageIdentity(stored)).toBe(messageIdentity(serializeMessage(line('hello'))));
    });

    test('an already saved line is restored without them', () => {
        const old = decorate(line('hello')).outerHTML;
        const restored = parseStoredMessage(old);

        expect(restored.querySelector('.tm-gm-chat-btns')).toBeNull();
        expect(restored.querySelector('[data-tm-time], [title]')).toBeNull();
        expect(restored.textContent).toContain('hello');
        expect(messageIdentity(old)).toBe(messageIdentity(restored.outerHTML));
    });
});

describe('Escape with one of their popups open', () => {
    // Their listeners are all on `document` and remove the popup without marking the event; two of them capture
    test.each([
        ['quick view card', { className: 'tmx-mb-card' }, false],
        ['no quick view note', { className: 'tm-gm-noqv-pop' }, false],
        ['ability popup', { id: 'tm-combat-ability-popup' }, true],
        ['upload mark popup', { className: 'tm-ub-pop tm-ub-floating' }, true],
    ])('one press closes only their %s', (_name, props, capture) => {
        const card = Object.assign(document.createElement('div'), props);
        document.body.append(card);
        const theirs = (event) => event.key === 'Escape' && card.remove();
        document.addEventListener('keydown', theirs, capture);
        const close = vi.fn();
        const handle = registerEscapeClose(close);
        const press = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

        press();
        expect(card.isConnected).toBe(false);
        expect(close).not.toHaveBeenCalled();
        press();
        expect(close).toHaveBeenCalledTimes(1);

        handle.release();
        document.removeEventListener('keydown', theirs, capture);
    });
});
