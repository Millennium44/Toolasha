/**
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    characterData: null,
    wsHandlers: {},
    dmHandlers: {},
    observers: {},
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => game.setting },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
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
        onReady: (id, callback) => {
            callback();
            return () => {};
        },
    },
}));

const partyBadgeSplit = (await import('./party-badge-split.js')).default;
const { splitUnread } = await import('./party-badge-split.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const line = (system, over = {}) => ({
    id: Math.random(),
    chan: '/chat_channel_types/party',
    t: '2026-12-03T01:00:00Z',
    cId: 1,
    isSystemMessage: system,
    m: system ? 'systemChatMessage.partyKeyCount' : 'hi',
    ...over,
});

/** The tab strip the way the game draws it: a tablist of buttons, each with a badge span. */
function drawTabs() {
    document.body.innerHTML = `
        <div class="Chat_tabsComponentContainer__3ZoKe">
            <div role="tablist">
                <button role="tab" data-mention-channel="/chat_channel_types/guild"><span class="MuiBadge-root">Guild<span class="MuiBadge-badge MuiBadge-invisible">0</span></span></button>
                <button role="tab" id="party" data-mention-channel="/chat_channel_types/party"><span class="MuiBadge-root">Party<span class="MuiBadge-badge">0</span></span></button>
            </div>
            <div class="messages"></div>
        </div>`;
    document.getElementById('party').querySelector('.MuiBadge-badge').classList.add('MuiBadge-invisible');
    return document.getElementById('party');
}

/** What the game does to its badge: set the number and show/hide it. */
function gameBadge(button, count, visible = count > 0) {
    const badge = button.querySelector('.MuiBadge-badge');
    badge.textContent = String(count);
    badge.classList.toggle('MuiBadge-invisible', !visible);
}

const attach = () =>
    game.observers.Chat_tabsComponentContainer(document.querySelector('.Chat_tabsComponentContainer__3ZoKe'));

async function start(history = []) {
    game.characterData = { partyChatHistory: history };
    await partyBadgeSplit.initialize();
    attach();
}

describe('splitUnread', () => {
    test('the last N lines decide the split', () => {
        const flags = [false, true, true, false, true];
        expect(splitUnread(flags, 3)).toEqual({ chat: 1, notices: 2 });
        expect(splitUnread(flags, 0)).toEqual({ chat: 0, notices: 0 });
        expect(splitUnread(flags, 5)).toEqual({ chat: 2, notices: 3 });
    });

    test('a count the buffer cannot back is refused', () => {
        expect(splitUnread([true], 2)).toBeNull();
        expect(splitUnread([], 1)).toBeNull();
        expect(splitUnread([true], -1)).toBeNull();
        expect(splitUnread([true], Number.NaN)).toBeNull();
    });
});

describe('party badge split', () => {
    let party;
    beforeEach(() => {
        partyBadgeSplit.disable();
        game.setting = true;
        game.wsHandlers = {};
        game.dmHandlers = {};
        game.observers = {};
        document.head.innerHTML = '';
        party = drawTabs();
    });

    test('notices only: the game badge is hidden and the notice count is drawn', async () => {
        await start([line(false), line(true), line(true)]);
        gameBadge(party, 2);
        await flush();

        expect(party.getAttribute('data-mwi-pbs')).toBe('notes');
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('"2"');
        expect(document.getElementById('mwi-party-badge-split-style')).not.toBeNull();
    });

    test('chat and notices: the game badge shows chat only, notices beside the name', async () => {
        await start([line(true), line(true), line(false), line(false)]);
        gameBadge(party, 4);
        await flush();

        expect(party.getAttribute('data-mwi-pbs')).toBe('both');
        expect(party.style.getPropertyValue('--mwi-pbs-chat')).toBe('"2"');
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('"2"');
    });

    test('chat only: the game badge is left alone', async () => {
        await start([line(false), line(false)]);
        gameBadge(party, 2);
        await flush();

        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
        expect(party.style.getPropertyValue('--mwi-pbs-chat')).toBe('');
    });

    test('a live notice, then the game raising its badge, moves the count through a real mutation', async () => {
        await start([line(false)]);
        gameBadge(party, 1);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);

        game.wsHandlers.chat_message_received({ message: line(true) });
        gameBadge(party, 2);
        await flush();

        expect(party.getAttribute('data-mwi-pbs')).toBe('both');
        expect(party.style.getPropertyValue('--mwi-pbs-chat')).toBe('"1"');
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('"1"');
    });

    test('opening the tab (badge hidden, stale number left in it) clears both', async () => {
        await start([line(true), line(true)]);
        gameBadge(party, 2);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(true);

        // The game hides the badge but keeps the last number in its text
        party.querySelector('.MuiBadge-badge').classList.add('MuiBadge-invisible');
        await flush();

        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('');
    });

    test('a capped badge or a count beyond the buffer is not split', async () => {
        await start([line(true)]);
        gameBadge(party, '99+');
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);

        gameBadge(party, 5, true);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
    });

    test('a non-party line never enters the buffer, and a system line with any key counts', async () => {
        await start([]);
        game.wsHandlers.chat_message_received({ message: line(true, { chan: '/chat_channel_types/guild' }) });
        game.wsHandlers.chat_message_received({
            message: line(true, { m: 'systemChatMessage.partyBattleStarted' }),
        });
        expect(partyBadgeSplit.flags).toEqual([true]);
    });

    test('a new backlog replaces the buffer (reconnect, character switch)', async () => {
        await start([line(true), line(true)]);
        game.wsHandlers.init_character_data({ partyChatHistory: [line(false), line(false)] });
        gameBadge(party, 2);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);

        game.characterData = { partyChatHistory: [line(true), line(true)] };
        game.dmHandlers.character_switched();
        await flush();
        expect(party.getAttribute('data-mwi-pbs')).toBe('notes');
    });

    test('no party: no Party tab means nothing is touched; the tab appearing later is picked up', async () => {
        document.querySelector('#party').remove();
        await start([line(true)]);
        expect(document.querySelector('[data-mwi-pbs]')).toBeNull();

        const tablist = document.querySelector('[role="tablist"]');
        tablist.insertAdjacentHTML(
            'beforeend',
            '<button role="tab" id="party2"><span class="MuiBadge-root">Party<span class="MuiBadge-badge">1</span></span></button>'
        );
        await flush();
        expect(document.getElementById('party2').getAttribute('data-mwi-pbs')).toBe('notes');
    });

    test("the tab is found by the game's React key when its name is not English", async () => {
        const button = document.getElementById('party');
        button.removeAttribute('data-mention-channel');
        button.querySelector('.MuiBadge-root').firstChild.textContent = '队伍';
        const buttonFiber = { stateNode: button, return: { key: '.$/chat_channel_types/party', return: null } };
        const guildFiber = {
            stateNode: document.querySelector('[role="tab"]'),
            return: { key: '.$/chat_channel_types/guild', return: null },
            sibling: buttonFiber,
        };
        document.querySelector('[role="tab"]').removeAttribute('data-mention-channel');
        document.getElementById('root') || document.body.insertAdjacentHTML('beforeend', '<div id="root"></div>');
        document.getElementById('root')._reactRootContainer = { current: { child: guildFiber } };

        await start([line(true), line(true)]);
        gameBadge(party, 2);
        await flush();

        expect(party.getAttribute('data-mwi-pbs')).toBe('notes');
        expect(document.querySelector('[role="tab"]').hasAttribute('data-mwi-pbs')).toBe(false);
    });

    test('disable removes the attributes, the style and every listener', async () => {
        await start([line(true), line(true)]);
        gameBadge(party, 2);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(true);

        partyBadgeSplit.disable();

        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('');
        expect(document.getElementById('mwi-party-badge-split-style')).toBeNull();
        expect(game.wsHandlers.chat_message_received).toBeUndefined();
        expect(game.wsHandlers.init_character_data).toBeUndefined();
        expect(game.dmHandlers.character_switched).toBeUndefined();
        expect(game.observers.Chat_tabsComponentContainer).toBeUndefined();

        // The game's own badge keeps working with nothing of ours left behind
        gameBadge(party, 3);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
    });

    test('with the setting off, initialize does nothing; switching on later starts it', async () => {
        game.setting = false;
        game.characterData = { partyChatHistory: [line(true)] };
        await partyBadgeSplit.initialize();
        expect(game.wsHandlers.chat_message_received).toBeUndefined();

        game.setting = true;
        await partyBadgeSplit.initialize();
        attach();
        gameBadge(party, 1);
        await flush();
        expect(party.getAttribute('data-mwi-pbs')).toBe('notes');
    });
});
