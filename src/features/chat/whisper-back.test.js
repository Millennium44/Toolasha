/**
 * @vitest-environment happy-dom
 *
 * Opening the Whisper tab fills "/w Name " for the last player who whispered this
 * character. Every case presses a real tab button; the fake game handler flips
 * `aria-selected` on the mouse going down, as the game does.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: {},
    characterId: '32030',
    name: 'Me_1',
    blocked: {},
    switching: false,
    socket: {},
    ws: {},
    events: {},
    coarse: false,
    saved: null,
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: (id) => game.settings[id] } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterName: () => game.name,
        getBlockedCharacterMap: () => game.blocked,
        getIsCharacterSwitching: () => game.switching,
        isFromActiveSocket: (context) => context?.socket === game.socket,
        on: (event, handler) => (game.events[event] = handler),
        off: (event) => delete game.events[event],
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (game.ws[type] = handler),
        off: (type) => delete game.ws[type],
        onSocketEvent: () => {},
    },
}));
vi.mock('../../utils/mobile.js', () => ({ hasCoarsePointer: () => game.coarse }));
vi.mock('./chat-history-persistence.js', async (importOriginal) => {
    const original = await importOriginal();
    const { characterKey } = await import('../../utils/character-key.js');
    return {
        ...original,
        default: {
            get context() {
                return game.saved && { charKey: characterKey(original.CHAT_HISTORY_KEY_BASE) };
            },
            messagesFor: (key) => (key === 'tab2:ch:/chat_channel_types/whisper' ? game.saved : null),
        },
    };
});

const { default: whisperBack } = await import('./whisper-back.js');
const { wireEntryFrom, wireLineFrom } = await import('./chat-wire-line.js');

const WHISPER = '/chat_channel_types/whisper';
let nextId = 1;

/** The shape both sockets were measured to receive (2026-11-30). */
function whisper(from, { at = 0, cId = 100, rId = 32030, rName = 'Me_1', ...rest } = {}) {
    const t = new Date(Date.UTC(2026, 11, 20, 12, 0, at)).toISOString();
    return { id: nextId++, chan: WHISPER, t, cId, sName: from, rId, rName, m: 'hi', ...rest };
}

const hear = (message, socket = game.socket) => game.ws.chat_message_received({ message }, { socket });

const TABS = [
    ['general', 'General'],
    ['whisper', 'Whisper'],
    ['trade', 'Trade'],
];

/** A chat panel: the tab strip and the input the game shares between tabs. */
function mountChat({ labels = {}, fiber = false, tagged = false } = {}) {
    document.body.innerHTML = `<div class="Chat_chat__a"><div class="Chat_tabsComponentContainer__b"><div role="tablist">${TABS.map(
        ([id, label]) =>
            `<button role="tab" data-id="${id}" aria-selected="${id === 'general'}">${labels[id] || label}</button>`
    ).join('')}</div></div><div class="Chat_chatInputContainer__c"><form><input /></form></div></div>
        <div id="root"></div>`;
    const input = document.querySelector('input');
    input.getClientRects = () => [{}];
    for (const button of document.querySelectorAll('button')) {
        if (tagged) button.dataset.mentionChannel = `/chat_channel_types/${button.dataset.id}`;
        button.addEventListener('mousedown', () => select(button.dataset.id));
    }
    if (fiber) mountFiber();
    return input;
}

/** The game's React keys on the tabs, and its chat component with its lists. */
function mountFiber(lists) {
    const fibers = [...document.querySelectorAll('button')].map((node) => ({
        stateNode: node,
        return: { key: `.$/chat_channel_types/${node.dataset.id}` },
    }));
    if (lists) {
        fibers.push({
            stateNode: { state: { chatHistoryByChannelDict: lists }, updater: { isMounted: () => true } },
        });
    }
    fibers.forEach((fiber, i) => (fiber.sibling = fibers[i + 1]));
    document.getElementById('root')._reactRootContainer = { current: { child: fibers[0] } };
}

function select(id) {
    for (const button of document.querySelectorAll('button')) {
        button.setAttribute('aria-selected', String(button.dataset.id === id));
    }
}

const tab = (id) => document.querySelector(`button[data-id="${id}"]`);
/** Press a tab and let the deferred fill and observers run. */
async function press(id) {
    // The order a real press was measured in (2026-12-26): the game switches between pointerdown and click
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        tab(id).dispatchEvent(new Event(type, { bubbles: true }));
    }
    tab(id).click();
    await new Promise((resolve) => setTimeout(resolve, 5));
}

/** Typing, as the browser does it: the value changes and an input event follows. */
function type(input, value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
    Object.assign(game, {
        settings: { chat_whisperBack: true },
        characterId: '32030',
        name: 'Me_1',
        blocked: {},
        switching: false,
        coarse: false,
        saved: null,
    });
    whisperBack.initialize();
});

afterEach(() => {
    whisperBack.disable();
    document.body.innerHTML = '';
});

describe('opening the Whisper tab', () => {
    test('fills the newest incoming sender, with the cursor at the end, and sends nothing', async () => {
        const input = mountChat();
        const submit = vi.fn();
        input.form.addEventListener('submit', submit);
        hear(whisper('Older', { at: 1 }));
        hear(whisper('xX_Newest_99', { at: 5, cId: 101 }));
        await press('whisper');
        expect(input.value).toBe('/w xX_Newest_99 ');
        expect(document.activeElement).toBe(input);
        expect(input.selectionStart).toBe(input.value.length);
        expect(submit).not.toHaveBeenCalled();
    });

    test('own sent whispers, system lines, deleted lines and odd names do not count', async () => {
        const input = mountChat();
        hear(whisper('Friend', { at: 1 }));
        hear(whisper('Me_1', { at: 2, cId: 32030, rId: 5, rName: 'Other' }));
        hear(whisper('Sys', { at: 3, isSystemMessage: true }));
        hear(whisper('Gone', { at: 4, isDeleted: true }));
        hear(whisper('bad name"<b>', { at: 5 }));
        await press('whisper');
        expect(input.value).toBe('/w Friend ');
    });

    test('a blocked sender is skipped, by id or name, including one blocked after whispering', async () => {
        const input = mountChat();
        hear(whisper('Friend', { at: 1 }));
        hear(whisper('Renamed', { at: 2, cId: 7 }));
        hear(whisper('Nuisance', { at: 3, cId: 8 }));
        game.blocked = { 7: 'OldName', 999: 'nuisance' };
        await press('whisper');
        expect(input.value).toBe('/w Friend ');
    });

    test('nothing to reply to leaves the box alone', async () => {
        const input = mountChat();
        await press('whisper');
        expect(input.value).toBe('');
    });

    test('typed text is never replaced', async () => {
        const input = mountChat();
        hear(whisper('Friend'));
        type(input, 'selling cheese');
        await press('whisper');
        expect(input.value).toBe('selling cheese');
        await press('trade');
        expect(input.value).toBe('selling cheese');
    });

    test('nothing is filled again while the tab stays open', async () => {
        const input = mountChat();
        hear(whisper('Friend', { at: 1 }));
        await press('whisper');
        type(input, '');
        hear(whisper('Second', { at: 2 }));
        await press('whisper');
        expect(input.value).toBe('');
    });

    test('an edited fill is kept on leaving and on return', async () => {
        const input = mountChat();
        hear(whisper('Friend'));
        await press('whisper');
        type(input, '/w Friend on my way');
        await press('trade');
        await press('whisper');
        expect(input.value).toBe('/w Friend on my way');
    });

    test('text the player typed themselves that matches a sent fill is not cleared', async () => {
        const input = mountChat();
        hear(whisper('Friend'));
        await press('whisper');
        input.value = ''; // sent: the game empties the box without an input event
        type(input, '/w Friend ');
        await press('trade');
        expect(input.value).toBe('/w Friend ');
    });

    test('an untouched fill is cleared on leaving, and filled afresh on return', async () => {
        const input = mountChat();
        hear(whisper('Friend', { at: 1 }));
        await press('whisper');
        await press('trade');
        expect(input.value).toBe('');
        hear(whisper('Second', { at: 2 }));
        await press('whisper');
        expect(input.value).toBe('/w Second ');
    });

    test('an untouched fill is cleared when the chat switches without a tab press', async () => {
        const input = mountChat();
        hear(whisper('Friend'));
        await press('whisper');
        select('trade');
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(input.value).toBe('');
    });

    test('the mention badge, which switches no tab, clears nothing', async () => {
        const input = mountChat();
        hear(whisper('Friend'));
        await press('whisper');
        const badge = document.createElement('span');
        badge.className = 'mwi-mention-badge';
        tab('trade').appendChild(badge);
        badge.addEventListener('click', (e) => e.stopPropagation());
        badge.click();
        expect(input.value).toBe('/w Friend ');
    });

    test('a phone does not get focus', async () => {
        game.coarse = true;
        const input = mountChat();
        const focus = vi.spyOn(input, 'focus');
        hear(whisper('Friend'));
        await press('whisper');
        expect(input.value).toBe('/w Friend ');
        expect(focus).not.toHaveBeenCalled();
    });
});

describe('finding the Whisper tab in another language', () => {
    const labels = { general: '综合', whisper: '私聊2', trade: '交易' };

    test('by the React key', async () => {
        const input = mountChat({ labels, fiber: true });
        hear(whisper('Friend'));
        await press('trade');
        expect(input.value).toBe('');
        await press('whisper');
        expect(input.value).toBe('/w Friend ');
    });

    test('by the mention tracker tag when React cannot be read', async () => {
        const input = mountChat({ labels, tagged: true });
        hear(whisper('Friend'));
        await press('whisper');
        expect(input.value).toBe('/w Friend ');
    });
});

describe('after a reload', () => {
    test("seeds from the game's own whisper list", async () => {
        const input = mountChat();
        mountFiber({ [WHISPER]: [whisper('FromLogin', { at: 1 }), whisper('Me_1', { at: 2, cId: 32030, rId: 4 })] });
        await press('whisper');
        expect(input.value).toBe('/w FromLogin ');
    });

    test('seeds from saved data lines and rendered lines, newest wins', async () => {
        const input = mountChat();
        const line = wireLineFrom(wireEntryFrom(whisper('Stored', { at: 1 })));
        const rendered = (name, stamp, extra = '') =>
            `<div class="ChatMessage_chatMessage__x ${extra}"><span class="ChatMessage_timestamp__x">[${stamp}] </span>` +
            `<span class="ChatMessage_name__x ${extra}"><div class="CharacterName_name__x" data-name="${name}">` +
            `<span>${name}</span></div></span><span>: hello</span></div>`;
        game.saved = [line, rendered('Sent', '12/21 12:00:00 PM', 'ChatMessage_sentWhisper__x')];
        await press('whisper');
        expect(input.value).toBe('/w Stored ');
        await press('trade');
        game.saved.push(rendered('Drawn', '12/21 12:00:00 PM'));
        await press('whisper');
        expect(input.value).toBe('/w Drawn ');
    });
});

describe('character switch, disable and the setting', () => {
    test("a late message from the departing character's socket is ignored", async () => {
        const input = mountChat();
        hear(whisper('Stale'), {});
        await press('whisper');
        expect(input.value).toBe('');
    });

    test('the switch clears the fill and the remembered name', async () => {
        const input = mountChat();
        hear(whisper('Friend'));
        await press('whisper');
        game.events.character_switching();
        expect(input.value).toBe('');
        game.characterId = '30404';
        await press('trade');
        await press('whisper');
        expect(input.value).toBe('');
    });

    test("another character's whisper is never offered", async () => {
        const input = mountChat();
        mountFiber({ [WHISPER]: [whisper('NotMine', { rId: 30404 })] });
        await press('whisper');
        expect(input.value).toBe('');
    });

    test('disable removes the listeners and an untouched fill; switching on again works', async () => {
        const input = mountChat();
        hear(whisper('Friend'));
        await press('whisper');
        whisperBack.disable();
        expect(input.value).toBe('');
        expect(game.ws.chat_message_received).toBeUndefined();
        expect(game.events.character_switching).toBeUndefined();
        await press('trade');
        await press('whisper');
        expect(input.value).toBe('');

        whisperBack.initialize();
        hear(whisper('Again'));
        await press('trade');
        await press('whisper');
        expect(input.value).toBe('/w Again ');
    });

    test('does nothing with the setting off', () => {
        whisperBack.disable();
        game.settings.chat_whisperBack = false;
        whisperBack.initialize();
        expect(game.ws.chat_message_received).toBeUndefined();
    });
});

describe('another script\u2019s tab over the chat', () => {
    test('pressing Whisper from it fills, though the game tab stayed selected underneath', async () => {
        const input = mountChat();
        whisperBack.initialize();
        hear(whisper('Ann'));
        await press('whisper');
        type(input, '');
        const theirs = document.createElement('button');
        theirs.className = 'tm-gn-tab';
        theirs.setAttribute('role', 'tab');
        theirs.setAttribute('aria-selected', 'true');
        document.querySelector('[role="tablist"]').append(theirs);
        // Their tab closes as soon as one of the game's is clicked
        document.querySelector('[role="tablist"]').addEventListener('click', () => theirs.remove(), true);

        await press('whisper');

        expect(input.value).toBe('/w Ann ');
    });
});
