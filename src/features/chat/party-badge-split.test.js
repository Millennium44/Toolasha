/**
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    observers: {},
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => game.setting },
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

const PARTY = '/chat_channel_types/party';
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let nextId = 1;
/** A party line in the shape the game keeps it: id, chan, t, cId, isSystemMessage, m (systemMetadata on notices). */
const line = (system, over = {}) => ({
    id: nextId++,
    chan: PARTY,
    t: '2026-12-03T14:07:20.988153784Z',
    cId: 30404,
    isSystemMessage: system,
    m: system ? 'systemChatMessage.partyKeyCount' : 'hi',
    ...(system ? { systemMetadata: '{}' } : {}),
    ...over,
});

/**
 * The game's chat component: a class instance whose state holds every channel's lines,
 * mounted under the root fiber the way the game's tree reaches it.
 */
function mountChat(partyLines, { mounted = true } = {}) {
    const instance = {
        state: {
            chatHistoryByChannelDict: { [PARTY]: partyLines, '/chat_channel_types/guild': [line(false)] },
            channelNewMessageCountDict: { [PARTY]: 0 },
        },
        updater: { isMounted: () => instance.mounted },
        mounted,
    };
    const root = document.getElementById('root') || document.body.appendChild(document.createElement('div'));
    root.id = 'root';
    const existing = root._reactRootContainer?.current;
    const chatFiber = { stateNode: instance, child: null, sibling: existing?.child || null };
    root._reactRootContainer = { current: { child: { stateNode: null, child: chatFiber } } };
    return instance;
}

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

async function start(partyLines = []) {
    const chat = mountChat(partyLines);
    await partyBadgeSplit.initialize();
    attach();
    return chat;
}

describe('splitUnread', () => {
    const of = (...flags) => flags.map((f) => ({ isSystemMessage: f }));

    test('the last N lines decide the split', () => {
        const lines = of(false, true, true, false, true);
        expect(splitUnread(lines, 3)).toEqual({ chat: 1, notices: 2 });
        expect(splitUnread(lines, 0)).toEqual({ chat: 0, notices: 0 });
        expect(splitUnread(lines, 5)).toEqual({ chat: 2, notices: 3 });
    });

    test('a count the lines cannot back, or no lines at all, is refused', () => {
        expect(splitUnread(of(true), 2)).toBeNull();
        expect(splitUnread([], 1)).toBeNull();
        expect(splitUnread(of(true), -1)).toBeNull();
        expect(splitUnread(of(true), Number.NaN)).toBeNull();
        expect(splitUnread(null, 1)).toBeNull();
    });
});

describe('party badge split', () => {
    let party;
    beforeEach(() => {
        partyBadgeSplit.disable();
        game.setting = true;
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

    test('a live line the game adds, then its badge rising, re-splits through a real mutation', async () => {
        const chat = await start([line(false)]);
        gameBadge(party, 1);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);

        // The game replaces its list with a new array and re-renders the badge in the same commit
        chat.state = {
            ...chat.state,
            chatHistoryByChannelDict: { [PARTY]: [...chat.state.chatHistoryByChannelDict[PARTY], line(true)] },
        };
        gameBadge(party, 2);
        await flush();

        expect(party.getAttribute('data-mwi-pbs')).toBe('both');
        expect(party.style.getPropertyValue('--mwi-pbs-chat')).toBe('"1"');
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('"1"');
    });

    test('switched on mid-session, the lines that came while it was off decide the split', async () => {
        // The login backlog ended in notices; a player then wrote while the setting was off.
        // The game's own list has that line, so the badge's newest line is chat, not a notice.
        await start([line(true), line(true), line(true), line(false)]);
        gameBadge(party, 1);
        await flush();

        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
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

    test('a capped badge or a count beyond the game list is not split', async () => {
        await start([line(true)]);
        gameBadge(party, '99+');
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);

        gameBadge(party, 5, true);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
    });

    test("no game chat component to read: the game's badge is left alone", async () => {
        await partyBadgeSplit.initialize();
        attach();
        gameBadge(party, 2);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
    });

    test('a notice with any key counts, and another channel never enters the split', async () => {
        const chat = await start([line(false), line(true, { m: 'systemChatMessage.partyBattleStarted' })]);
        chat.state.chatHistoryByChannelDict['/chat_channel_types/guild'] = [line(true), line(true), line(true)];
        gameBadge(party, 2);
        await flush();

        expect(party.getAttribute('data-mwi-pbs')).toBe('both');
        expect(party.style.getPropertyValue('--mwi-pbs-chat')).toBe('"1"');
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('"1"');
    });

    test('a remounted chat (character switch) is found again, never read from the unmounted one', async () => {
        const old = await start([line(true), line(true)]);
        gameBadge(party, 2);
        await flush();
        expect(party.getAttribute('data-mwi-pbs')).toBe('notes');

        old.mounted = false;
        mountChat([line(false), line(false)]);
        gameBadge(party, 1);
        gameBadge(party, 2);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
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
        const guildButton = document.querySelector('[role="tab"]');
        guildButton.removeAttribute('data-mention-channel');
        const buttonFiber = { stateNode: button, return: { key: '.$/chat_channel_types/party', return: null } };
        const guildFiber = {
            stateNode: guildButton,
            return: { key: '.$/chat_channel_types/guild', return: null },
            sibling: buttonFiber,
        };
        document.body.insertAdjacentHTML('beforeend', '<div id="root"></div>');
        document.getElementById('root')._reactRootContainer = { current: { child: guildFiber } };

        await start([line(true), line(true)]);
        gameBadge(party, 2);
        await flush();

        expect(party.getAttribute('data-mwi-pbs')).toBe('notes');
        expect(guildButton.hasAttribute('data-mwi-pbs')).toBe(false);
    });

    test('disable removes the attributes, the style and every observer', async () => {
        await start([line(true), line(true)]);
        gameBadge(party, 2);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(true);

        partyBadgeSplit.disable();

        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
        expect(party.style.getPropertyValue('--mwi-pbs-notes')).toBe('');
        expect(document.getElementById('mwi-party-badge-split-style')).toBeNull();
        expect(game.observers.Chat_tabsComponentContainer).toBeUndefined();
        expect(partyBadgeSplit.chatComponent).toBeNull();

        // The game's own badge keeps working with nothing of ours left behind
        gameBadge(party, 3);
        await flush();
        expect(party.hasAttribute('data-mwi-pbs')).toBe(false);
    });

    test('with the setting off, initialize does nothing; switching on later starts it', async () => {
        game.setting = false;
        mountChat([line(true)]);
        await partyBadgeSplit.initialize();
        expect(game.observers.Chat_tabsComponentContainer).toBeUndefined();

        game.setting = true;
        await partyBadgeSplit.initialize();
        attach();
        gameBadge(party, 1);
        await flush();
        expect(party.getAttribute('data-mwi-pbs')).toBe('notes');
    });
});
