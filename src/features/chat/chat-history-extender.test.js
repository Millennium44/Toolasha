/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { settingValues } = vi.hoisted(() => ({
    settingValues: { chatHistoryExtender: true, chatHistoryExtender_maxHistory: null },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn((key) => settingValues[key] ?? true),
        getSettingValue: vi.fn((key) => settingValues[key]),
    },
}));

const observerReady = vi.hoisted(() => ({ handlers: [], domReady: true }));
const profile = vi.hoisted(() => ({ openPlayerProfile: vi.fn() }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn(() => () => {}),
        // Mirrors the real DOMObserver.onReady: immediate when already attached (the default),
        // deferred until the readiness-gap test fires it by hand otherwise.
        onReady: vi.fn((name, callback) => {
            const handler = { name, callback };
            observerReady.handlers.push(handler);
            if (observerReady.domReady) callback();
            return () => {
                observerReady.handlers = observerReady.handlers.filter((h) => h !== handler);
            };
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

// Only reached once a test gives a container a real tab strip (a `ch:`-keyed
// tab), so id correlation and deletion can go all the way through
// chat-history-persistence.js's storage calls — none of the fiber/hydration
// tests above touch this.
const db = vi.hoisted(() => ({ settings: {}, failReads: false, readGate: null }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, store, fallback = null) => {
            const bucket = db[store] || {};
            return Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : fallback;
        }),
        // The read chat history goes through: `null` when the database could
        // not be read, `{found, value}` otherwise — the real `tryGet`'s shape.
        // The batched read, answered through the per-key `tryGet` below: all or nothing, as the real one is
        tryGetMany: async function (keys, store) {
            // Issued together, in order, as the one transaction would
            const reads = await Promise.all(keys.map((key) => this.tryGet(key, store)));
            if (reads.some((read) => read === null || read === undefined)) return null;
            return new Map(keys.map((key, i) => [key, reads[i]]));
        },
        tryGet: vi.fn(async (key, store) => {
            if (db.failReads) return null;
            if (db.readGate) await db.readGate;
            const bucket = db[store] || {};
            return Object.prototype.hasOwnProperty.call(bucket, key)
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
            const found = Object.prototype.hasOwnProperty.call(db[store], key);
            const next = mutate(found ? JSON.parse(JSON.stringify(db[store][key])) : undefined, found);
            if (next === undefined) return { written: false, value: db[store][key] };
            db[store][key] = JSON.parse(JSON.stringify(next));
            return { written: true, value: JSON.parse(JSON.stringify(next)) };
        }),
        isQuotaExceeded: vi.fn(() => false),
        onBeforeTeardown: vi.fn(() => () => {}),
    },
}));
vi.mock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_char1` }));
vi.mock('../../core/data-manager.js', () => ({ default: { getItemDetails: vi.fn(() => null) } }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: profile.openPlayerProfile,
    fillProfileCommand: vi.fn(),
    findChatInput: vi.fn(() => null),
    getGameCore: vi.fn(() => null),
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));

import chatHistoryExtender, { liveBoundary, tabKeyForChannel } from './chat-history-extender.js';
import chatHistoryPersistence, { CHAT_HISTORY_KEY_BASE, publicRecordKey } from './chat-history-persistence.js';

/** Trade's own record: each public channel has one. */
const TRADE_KEY = publicRecordKey('/chat_channel_types/trade');

const STORAGE_KEY = `${CHAT_HISTORY_KEY_BASE}_char1`;

/**
 * Every stored record's tabs as one map. Public channels and the character's own
 * tabs live in different records; a test about one line need not care which.
 */
const storedTabs = () => Object.assign({}, ...Object.values(db.settings || {}).map((record) => record?.tabs || {}));

/**
 * Build a minimal fiber tree and wire it under `#root._reactRootContainer`
 * the way the post-February-2026 game does: no `__reactProps$…`/`__reactFiber$…`
 * expando keys on the DOM nodes themselves, only the root container fiber.
 * @param {Array<{stateNode: Element, props?: object, children?: Array}>} tree
 */
function installFiberTree(rootDescription) {
    function build(desc) {
        const fiber = { stateNode: desc.stateNode, memoizedProps: desc.props || null, child: null, sibling: null };
        const children = desc.children || [];
        let prevSibling = null;
        for (const childDesc of children) {
            const childFiber = build(childDesc);
            if (!fiber.child) fiber.child = childFiber;
            if (prevSibling) prevSibling.sibling = childFiber;
            prevSibling = childFiber;
        }
        return fiber;
    }
    const rootFiber = build(rootDescription);
    const rootEl = document.getElementById('root') || document.body;
    rootEl._reactRootContainer = { current: rootFiber };
    return rootFiber;
}

function buildChatContainer() {
    document.body.innerHTML = `<div id="root"></div>`;
    const container = document.createElement('div');
    container.className = 'ChatHistory_chatHistory__abc';
    document.getElementById('root').appendChild(container);
    return container;
}

describe('chat-history-extender', () => {
    beforeEach(() => {
        settingValues.chatHistoryExtender = true;
        settingValues.chatHistoryExtender_maxHistory = null;
        observerReady.handlers = [];
        observerReady.domReady = true;
    });

    afterEach(async () => {
        await chatHistoryExtender.disable();
        document.body.innerHTML = '';
    });

    test('reads click handlers via the fiber tree, not a __reactProps$ expando key', () => {
        const container = buildChatContainer();
        const message = document.createElement('div');
        message.className = 'ChatMessage_chatMessage__xyz';
        const link = document.createElement('span');
        link.textContent = 'a marketplace listing';
        message.appendChild(link);
        container.appendChild(message);

        const onClick = vi.fn();
        // Deliberately no __reactProps$/__reactFiber$ keys anywhere on these
        // nodes — that access pattern was removed by the game in Feb 2026.
        installFiberTree({
            stateNode: document.getElementById('root'),
            children: [
                {
                    stateNode: container,
                    children: [{ stateNode: message, children: [{ stateNode: link, props: { onClick } }] }],
                },
            ],
        });

        chatHistoryExtender.initialize();

        // Hydration marks the element as interactive whenever the fiber walk
        // found a handler for it — proof the lookup no longer depends on the
        // removed __reactProps$ expando key. (The live element still gets its
        // clicks from React's own delegation, not this plumbing; the emulated
        // click path is exercised once the node is evicted into the history
        // buffer, in the test below.)
        expect(link.hasAttribute('data-mwi-uid')).toBe(true);
        expect(link.classList.contains('mwi-interactive')).toBe(true);
        expect(onClick).not.toHaveBeenCalled();
    });

    test('a whole backlog is hydrated from one walk of the React tree, on mount and in a later batch', async () => {
        const container = buildChatContainer();
        const lines = (prefix, count) =>
            Array.from({ length: count }, (_, i) => {
                const message = document.createElement('div');
                message.className = 'ChatMessage_chatMessage__xyz';
                const link = document.createElement('span');
                link.textContent = `${prefix} ${i}`;
                message.appendChild(link);
                container.appendChild(message);
                return { message, link, onClick: vi.fn() };
            });
        // Counts how often a walk starts at the root
        const wire = (all) => {
            const root = installFiberTree({
                stateNode: document.getElementById('root'),
                children: [
                    {
                        stateNode: container,
                        children: all.map(({ message, link, onClick }) => ({
                            stateNode: message,
                            children: [{ stateNode: link, props: { onClick } }],
                        })),
                    },
                ],
            });
            const walks = { count: 0 };
            const { child } = root;
            Object.defineProperty(root, 'child', {
                get: () => {
                    walks.count += 1;
                    return child;
                },
            });
            return walks;
        };
        const perWalk = 2; // the walk reads a fiber's `child` to test it and again to push it

        const first = lines('mounted', 5);
        let walks = wire(first);
        chatHistoryExtender.initialize();
        expect(walks.count).toBe(perWalk);

        const second = lines('added', 4);
        walks = wire([...first, ...second]);
        await vi.waitFor(() => expect(second.at(-1).message.dataset.mwiHydrated).toBe('true'));
        expect(walks.count).toBe(perWalk);

        const { interactionCache } = chatHistoryExtender;
        for (const { message, link, onClick } of [...first, ...second]) {
            expect(message.dataset.mwiHydrated).toBe('true');
            expect(interactionCache.get(link.getAttribute('data-mwi-uid')).onClick).toBe(onClick);
        }
    });

    test('a container mounted before the shared observer is ready is hydrated at readiness', () => {
        observerReady.domReady = false;
        const container = buildChatContainer();
        const message = document.createElement('div');
        message.className = 'ChatMessage_chatMessage__xyz';
        const link = document.createElement('span');
        message.appendChild(link);
        container.appendChild(message);

        installFiberTree({
            stateNode: document.getElementById('root'),
            children: [
                {
                    stateNode: container,
                    children: [{ stateNode: message, children: [{ stateNode: link, props: { onClick: vi.fn() } }] }],
                },
            ],
        });

        chatHistoryExtender.initialize();
        expect(link.hasAttribute('data-mwi-uid')).toBe(false);

        observerReady.handlers.forEach((h) => h.callback());
        expect(link.hasAttribute('data-mwi-uid')).toBe(true);
    });

    test('a message with no fiber-backed handlers is left un-hydrated rather than throwing', () => {
        const container = buildChatContainer();
        const message = document.createElement('div');
        message.className = 'ChatMessage_chatMessage__xyz';
        message.textContent = 'plain system message';
        container.appendChild(message);

        // No fiber tree installed at all (e.g. root not yet mounted) — the
        // lookup must degrade to "no props found", not throw.
        expect(() => chatHistoryExtender.initialize()).not.toThrow();
        expect(message.hasAttribute('data-mwi-uid')).toBe(false);
    });

    test('preserved history clone still dispatches the original React handler after the live node is removed', async () => {
        const container = buildChatContainer();
        const message = document.createElement('div');
        message.className = 'ChatMessage_chatMessage__xyz';
        const link = document.createElement('span');
        message.appendChild(link);
        container.appendChild(message);

        const onClick = vi.fn();
        installFiberTree({
            stateNode: document.getElementById('root'),
            children: [
                {
                    stateNode: container,
                    children: [{ stateNode: message, children: [{ stateNode: link, props: { onClick } }] }],
                },
            ],
        });

        chatHistoryExtender.initialize();
        expect(link.hasAttribute('data-mwi-uid')).toBe(true);

        // The game evicts the live message from its own buffer.
        container.removeChild(message);
        // MutationObserver callbacks land in a microtask.
        await Promise.resolve();
        await Promise.resolve();

        const buffer = container.querySelector('.mwi-history-buffer');
        const clonedLink = buffer.querySelector('[data-mwi-uid]');
        expect(clonedLink).not.toBeNull();

        clonedLink.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    test('an evicted sender opens its profile instead of its unmounted action menu', async () => {
        const container = buildChatContainer();
        const message = document.createElement('div');
        message.className = 'ChatMessage_chatMessage__xyz';
        message.innerHTML =
            '<span class="ChatMessage_timestamp__1">[12:00:00 PM] </span>' +
            '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
            '<div class="CharacterName_characterName__2FqyZ">' +
            '<div class="CharacterName_name__1amXp"><span>Alice</span></div></div></span>' +
            '<span>: hello</span>';
        container.appendChild(message);

        const openActionMenu = vi.fn();
        profile.openPlayerProfile.mockClear();
        const sender = message.querySelector('[class*="ChatMessage_name"]');
        installFiberTree({
            stateNode: document.getElementById('root'),
            children: [
                {
                    stateNode: container,
                    children: [
                        { stateNode: message, children: [{ stateNode: sender, props: { onClick: openActionMenu } }] },
                    ],
                },
            ],
        });

        chatHistoryExtender.initialize();
        container.removeChild(message);
        await Promise.resolve();
        await Promise.resolve();

        const bufferedName = container.querySelector('.mwi-history-buffer [class*="CharacterName_name"] span');
        bufferedName.dispatchEvent(new MouseEvent('click', { bubbles: true }));

        expect(openActionMenu).not.toHaveBeenCalled();
        expect(profile.openPlayerProfile).toHaveBeenCalledWith('Alice', { logPrefix: 'ChatHistoryPersistence' });
    });
});

/**
 * A September 2026 patch lets a player delete their own Trade/Recruit
 * messages, on top of the moderator deletion that already existed. It
 * arrives as `chat_message_updated`, carrying `{ id, chan, isDeleted }`.
 * These tests exercise the id correlation (`chat_message_received` →
 * `data-mwi-msg-id`) and the deletion/undeletion handling built on it — see
 * the "Message identity and deletion" section at the top of
 * chat-history-persistence.js.
 */
describe('chat-history-extender: message identity and deletion', () => {
    /** A live chat pane with a real tab strip — a `ch:`-keyed tab, unlike {@link buildChatContainer}. */
    function buildChannelChat(channel) {
        document.body.innerHTML = '<div id="root"><div class="Chat_tabsComponentContainer__x"></div></div>';
        const strip = document.querySelector('.Chat_tabsComponentContainer__x');
        const button = document.createElement('button');
        button.setAttribute('role', 'tab');
        button.setAttribute('data-mention-channel', channel);
        button.setAttribute('aria-selected', 'true');
        button.textContent = channel.split('/').pop();
        strip.appendChild(button);

        const container = document.createElement('div');
        container.className = 'ChatHistory_chatHistory__abc';
        document.getElementById('root').appendChild(container);
        return container;
    }

    /**
     * The game's real chat-line markup (mirrors chat-history-persistence.test.js's
     * `senderHTML`): a sender element the id correlator can find and read via
     * `senderNameFrom`, not just a flat text blob — the exact-match matcher
     * needs a real sender element to extract from.
     * @param {string} sender
     * @param {string} text
     */
    function makeMessage(sender, text) {
        const el = document.createElement('div');
        el.className = 'ChatMessage_chatMessage__xyz';
        el.innerHTML =
            '<span>[12:00:00 PM] </span>' +
            '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
            '<div class="CharacterName_characterName__2FqyZ">' +
            `<div class="CharacterName_name__1amXp"><span>${sender}</span></div></div></span>` +
            `<span>: ${text}</span>`;
        return el;
    }

    /**
     * A Trade/Recruit line naming an item, the shape confirmed live for a
     * `/chat_link_types/item` post: sender, ": ", then one
     * `ChatMessage_linkContainer` per link (each wrapping an
     * `Item_itemContainer`, same class chat-history-persistence.test.js's
     * `makeItemMessage` uses), then the trailing prose — never prose alone,
     * which is all a placeholder-stripped `m` holds (see
     * {@link messageWithPlaceholders}).
     * @param {string} sender
     * @param {string} prose
     * @param {number} [linkCount] - How many link elements to render
     * @param {string} [itemSlug] - Sprite id after the `#`; use a distinct one per
     *   link when a test needs the rendered links to be tellable apart by item
     */
    function makeLinkedMessage(sender, prose, linkCount = 1, itemSlug = 'cheese') {
        const el = document.createElement('div');
        el.className = 'ChatMessage_chatMessage__xyz';
        const links = Array.from(
            { length: linkCount },
            () =>
                '<div class="ChatMessage_linkContainer__1">' +
                '<div class="Item_itemContainer__1">' +
                `<svg><use href="/static/media/items_sprite.svg#${itemSlug}"></use></svg>` +
                '<span class="Item_count__1">13928</span>' +
                '<span class="Item_name__1">Cheese</span></div></div>'
        ).join('');
        el.innerHTML =
            '<span class="ChatMessage_timestamp__1">[12:48:32 PM] </span>' +
            '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
            '<div class="CharacterName_characterName__2FqyZ">' +
            `<div class="CharacterName_name__1amXp"><span>${sender}</span></div></div></span>` +
            '<span>: </span>' +
            links +
            `<span> ${prose}</span>`;
        return el;
    }

    /**
     * `linksMetadata`, shaped the way a live `/chat_link_types/item` post's
     * carried it: `[{"linkType":"/chat_link_types/item","itemHrid":"/items/cheese","itemCount":13928}]`.
     * `resolveLink()` in pop-out-chat.js reads the same field names for the
     * richer `market_listing` variant; this is the plain `item` shape that
     * was actually confirmed live.
     * @param {number} [count]
     * @param {string} [itemSlug] - Matches {@link makeLinkedMessage}'s `itemSlug`
     * @returns {string} A JSON string — `linksMetadata` is sent as one on the wire
     */
    function itemLinksMetadata(count = 1, itemSlug = 'cheese') {
        return JSON.stringify(
            Array.from({ length: count }, () => ({
                linkType: '/chat_link_types/item',
                itemHrid: `/items/${itemSlug}`,
                itemCount: 13928,
            }))
        );
    }

    /**
     * `chat_message_received`'s own `m`, with a `{{N}}` placeholder standing
     * in for each link — confirmed live: `m: "{{0}} test link, please ignore"`
     * for a one-link message.
     * @param {number} linkCount
     * @param {string} prose
     * @returns {string}
     */
    function messageWithPlaceholders(linkCount, prose) {
        if (!linkCount) return prose;
        const placeholders = Array.from({ length: linkCount }, (_, i) => `{{${i}}}`).join(' ');
        return `${placeholders} ${prose}`;
    }

    async function evict(container, node) {
        container.removeChild(node);
        await Promise.resolve();
        await Promise.resolve();
    }

    /** Let a mutation batch (and any hydrate/tag work it queues) land. */
    async function settle() {
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
    }

    beforeEach(() => {
        settingValues.chatHistoryExtender = true;
        settingValues.chatHistoryExtender_maxHistory = null;
        observerReady.handlers = [];
        observerReady.domReady = true;
        db.settings = {};
        db.failReads = false;
        db.readGate = null;
    });

    afterEach(async () => {
        await chatHistoryExtender.disable();
        chatHistoryPersistence.reset();
        document.body.innerHTML = '';
    });

    test('registers and unregisters chat_message_received/chat_message_updated with the feature lifecycle', () => {
        expect(wsHandlers.chat_message_received).toBeUndefined();
        expect(wsHandlers.chat_message_updated).toBeUndefined();

        chatHistoryExtender.initialize();
        expect(wsHandlers.chat_message_received).toBeTypeOf('function');
        expect(wsHandlers.chat_message_updated).toBeTypeOf('function');

        chatHistoryExtender.disable();
        expect(wsHandlers.chat_message_received).toBeUndefined();
        expect(wsHandlers.chat_message_updated).toBeUndefined();
    });

    test('a live message is tagged with the id its chat_message_received carried', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBe('msg-1');
    });

    test('a queued id is only claimed by a node whose content actually matches it', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        // Queued for the channel, but nothing renders while the tab stays open
        // showing something else — simulated here simply by never appending a
        // node for it before a second, unrelated node arrives.
        wsHandlers.chat_message_received({
            message: {
                id: 'msg-mismatch',
                chan: '/chat_channel_types/trade',
                sName: 'Bob',
                m: 'a totally different message',
            },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();

        // The queued entry's content does not appear in this node's text, so
        // it is left untagged rather than wrongly claiming msg-mismatch's id —
        // an untagged node can never be purged by a later deletion for an id
        // it was never actually the message for.
        expect(node.dataset.mwiMsgId).toBeUndefined();
    });

    test('a message whose text itself starts with a colon is still claimed', async () => {
        // The DOM reads "Bob: :D"; only the rendered separator is stripped, not the user's own colon
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-colon', chan: '/chat_channel_types/trade', sName: 'Bob', m: ':D' },
        });
        const node = makeMessage('Bob', ':D');
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBe('msg-colon');
    });

    test('near-miss content (overlapping sender/text prefixes) is never claimed — exact match only', async () => {
        // Codex's exact scenario: an earlier `Bob: hi` entry is a *substring*
        // of a later `Bob: hi there` node, and `Ann` is a substring of
        // `Anna` — the old `.includes()` matcher would wrongly claim across
        // either. Exact equality on both fields must reject both.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-bob-hi', chan: '/chat_channel_types/trade', sName: 'Bob', m: 'hi' },
        });
        const longerText = makeMessage('Bob', 'hi there');
        container.appendChild(longerText);
        await settle();
        expect(longerText.dataset.mwiMsgId).toBeUndefined();

        wsHandlers.chat_message_received({
            message: { id: 'msg-ann', chan: '/chat_channel_types/trade', sName: 'Ann', m: 'hello' },
        });
        const longerName = makeMessage('Anna', 'hello');
        container.appendChild(longerName);
        await settle();
        expect(longerName.dataset.mwiMsgId).toBeUndefined();
    });

    test('a Trade post naming an item is still tagged, even though the DOM renders more than m alone', async () => {
        // Live-confirmed shape: m carries a {{0}} placeholder where the link
        // renders ("{{0}} test link, please ignore"), linksMetadata is a JSON
        // string, and the DOM wraps the link in ChatMessage_linkContainer —
        // an exact whole-line comparison against raw m rejected every such
        // message, which is most Trade/Recruit traffic.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: {
                id: 'msg-1',
                chan: '/chat_channel_types/trade',
                sName: 'Alice',
                m: messageWithPlaceholders(1, 'test link, please ignore'),
                linksMetadata: itemLinksMetadata(1),
            },
        });
        const node = makeLinkedMessage('Alice', 'test link, please ignore', 1);
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBe('msg-1');
    });

    test('a link-count mismatch is never claimed, even with identical prose', async () => {
        // A candidate naming one link must not be claimed by a node rendering
        // a different number of links — the structural check the linked case
        // still needs, since two different linked messages can easily share
        // the same short prose.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: {
                id: 'msg-1',
                chan: '/chat_channel_types/trade',
                sName: 'Alice',
                m: messageWithPlaceholders(1, 'test link, please ignore'),
                linksMetadata: itemLinksMetadata(1),
            },
        });
        const noLinkNode = makeMessage('Alice', 'test link, please ignore');
        container.appendChild(noLinkNode);
        await settle();

        expect(noLinkNode.dataset.mwiMsgId).toBeUndefined();
    });

    test('a plain-text candidate is never claimed by a node that renders a link', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: {
                id: 'msg-1',
                chan: '/chat_channel_types/trade',
                sName: 'Alice',
                m: 'test link, please ignore',
            },
        });
        const linkedNode = makeLinkedMessage('Alice', 'test link, please ignore', 1);
        container.appendChild(linkedNode);
        await settle();

        expect(linkedNode.dataset.mwiMsgId).toBeUndefined();
    });

    test('a tagged linked message can still be purged by a later deletion', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: {
                id: 'msg-1',
                chan: '/chat_channel_types/trade',
                sName: 'Alice',
                m: messageWithPlaceholders(1, 'test link, please ignore'),
                linksMetadata: itemLinksMetadata(1),
            },
        });
        const node = makeLinkedMessage('Alice', 'test link, please ignore', 1);
        container.appendChild(node);
        await settle();
        expect(node.dataset.mwiMsgId).toBe('msg-1');

        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });

        expect(node.dataset.mwiSkipStore).toBe('1');
    });

    test('two queued candidates with identical sender and text are ambiguous — neither is tagged', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-dup-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'hi' },
        });
        wsHandlers.chat_message_received({
            message: { id: 'msg-dup-2', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'hi' },
        });
        const node = makeMessage('Alice', 'hi');
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBeUndefined();
    });

    test('two batched same-sender, same-prose posts linking different items each get their own id', async () => {
        // The gap accepted on PR 199: sender + body + link COUNT alone cannot
        // tell apart two batched posts that share prose and link count but
        // link different items. Comparing item identity (metadata itemHrid
        // vs. the rendered link's own sprite href, both via itemHridFrom)
        // closes it for item-shaped links.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: {
                id: 'msg-cheese',
                chan: '/chat_channel_types/trade',
                sName: 'Alice',
                m: messageWithPlaceholders(1, 'test link, please ignore'),
                linksMetadata: itemLinksMetadata(1, 'cheese'),
            },
        });
        wsHandlers.chat_message_received({
            message: {
                id: 'msg-milk',
                chan: '/chat_channel_types/trade',
                sName: 'Alice',
                m: messageWithPlaceholders(1, 'test link, please ignore'),
                linksMetadata: itemLinksMetadata(1, 'milk'),
            },
        });

        const cheeseNode = makeLinkedMessage('Alice', 'test link, please ignore', 1, 'cheese');
        const milkNode = makeLinkedMessage('Alice', 'test link, please ignore', 1, 'milk');
        container.appendChild(cheeseNode);
        container.appendChild(milkNode);
        await settle();

        expect(cheeseNode.dataset.mwiMsgId).toBe('msg-cheese');
        expect(milkNode.dataset.mwiMsgId).toBe('msg-milk');
    });

    test("a batch of several nodes added at once cannot let one steal another's id (the reported misattribution)", async () => {
        // The exact shape a backlog render takes: several messages the
        // correlator has queued ids for, but no DOM node yet — because the
        // tab was not showing this channel while they arrived — followed by
        // every one of them appearing in a single mutation batch once the tab
        // opens. A blind FIFO claim (the pre-fix behavior) would hand the
        // first-queued id to whichever node came first in that batch,
        // regardless of which message it actually was.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-old', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'old backlog line' },
        });
        wsHandlers.chat_message_received({
            message: { id: 'msg-new', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'brand new message' },
        });

        // Appended in the OPPOSITE order from how their ids were queued, and
        // synchronously — so they land in one mutation batch together, and a
        // position-based claim is provably wrong if it ever matches.
        const nodeA = makeMessage('Alice', 'brand new message');
        const nodeB = makeMessage('Alice', 'old backlog line');
        container.appendChild(nodeA);
        container.appendChild(nodeB);
        await settle();

        expect(nodeA.dataset.mwiMsgId).toBe('msg-new');
        expect(nodeB.dataset.mwiMsgId).toBe('msg-old');
    });

    test('a whisper/name tab is never tagged — no reliable channel correlation', async () => {
        document.body.innerHTML = '<div id="root"><div class="Chat_tabsComponentContainer__x"></div></div>';
        const strip = document.querySelector('.Chat_tabsComponentContainer__x');
        const button = document.createElement('button');
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', 'true');
        button.textContent = 'Alice';
        strip.appendChild(button);
        const container = document.createElement('div');
        container.className = 'ChatHistory_chatHistory__abc';
        document.getElementById('root').appendChild(container);

        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/whisper', sName: 'Alice', m: 'meet me at the tower' },
        });
        const node = makeMessage('Alice', 'meet me at the tower');
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBeUndefined();
    });

    test('a message that arrives already deleted is tagged skip-store, keeping its id', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: {
                id: 'msg-1',
                chan: '/chat_channel_types/trade',
                isDeleted: true,
                sName: 'Alice',
                m: 'a moderator sees this, deleted',
            },
        });
        const node = makeMessage('Alice', 'a moderator sees this, deleted');
        container.appendChild(node);
        await settle();

        // The id stays too, so a moderator's undelete can still find this node
        expect(node.dataset.mwiMsgId).toBeDefined();
        expect(node.dataset.mwiSkipStore).toBe('1');

        // Never buffered (a resurrection risk no less real than the
        // still-live case below) and never persisted, on eviction.
        await evict(container, node);
        await chatHistoryPersistence.flush();
        expect(container.querySelector('.mwi-history-buffer').textContent).not.toContain('deleted');
        expect(storedTabs()).toEqual({});
    });

    test('deleting an id already evicted into the buffer removes it from screen and from storage', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();
        await evict(container, node);
        await chatHistoryPersistence.flush();

        const tabKey = tabKeyForChannel('/chat_channel_types/trade');
        expect(storedTabs()[tabKey][0]).toContain('selling cheese');

        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });

        expect(container.querySelector('.mwi-history-buffer').textContent).not.toContain('selling cheese');
        await chatHistoryPersistence.flush();
        expect(storedTabs()[tabKey]).toBeUndefined();
    });

    /**
     * A line evicted while the restore's read is held open, whose earlier copy
     * is stored with other lines after it.
     * @param {string} channel - The pane's channel
     * @param {string} recordKey - The record its lines live in
     * @returns {Promise<string>} The buffer's text once the restore has landed
     */
    async function restoreAroundAnEvictedRepeat(channel, recordKey) {
        const tabKey = tabKeyForChannel(channel);
        const line = (stamp, sender, text) =>
            `<div class="ChatMessage_chatMessage__xyz"><span>[${stamp}] </span><span>${sender}</span><span>: ${text}</span></div>`;
        db.settings[recordKey] = {
            v: 1,
            savedAt: 1,
            tabs: {
                [tabKey]: [
                    line('12:00:00 PM', 'Alice', 'repeated'),
                    line('12:00:00 PM', 'Bob', 'between one'),
                    line('12:00:00 PM', 'Bob', 'between two'),
                    line('12:00:00 PM', 'Alice', 'repeated'),
                ],
            },
        };

        let release;
        db.readGate = new Promise((resolve) => {
            release = resolve;
        });
        const container = buildChannelChat(channel);
        chatHistoryExtender.initialize();
        // The later copy of the repeated line is evicted before the read lands.
        const node = document.createElement('div');
        node.className = 'ChatMessage_chatMessage__xyz';
        node.innerHTML = '<span>[12:00:00 PM] </span><span>Alice</span><span>: repeated</span>';
        container.appendChild(node);
        await Promise.resolve();
        await settle();
        container.removeChild(node);
        await settle();
        db.readGate = null;
        release();
        // The read, then the restore it feeds: how many turns that takes depends on
        // how many records the read covers, so it is waited for rather than counted.
        await chatHistoryPersistence.load();
        await settle();

        return container.querySelector('.mwi-history-buffer').textContent;
    }

    test('a line evicted while the restore read is in flight bounds it at its last stored copy', async () => {
        const text = await restoreAroundAnEvictedRepeat('/chat_channel_types/party', STORAGE_KEY);
        expect(text).toContain('between one');
        expect(text).toContain('between two');
    });

    test('a shared tab bounds a line evicted during the restore read at its last stored copy', async () => {
        const text = await restoreAroundAnEvictedRepeat('/chat_channel_types/trade', TRADE_KEY);
        expect(text).toContain('between one');
        expect(text).toContain('between two');
    });

    test('a deletion arriving while the initial restore is still in flight is not restored anyway', async () => {
        // Pre-populate storage the way an earlier session would have left it —
        // this is what the in-flight restore below is racing to insert.
        const tabKey = tabKeyForChannel('/chat_channel_types/trade');
        db.settings[STORAGE_KEY] = {
            v: 1,
            savedAt: 1,
            tabs: {
                [tabKey]: ['<div class="ChatMessage_chatMessage__x" data-mwi-msg-id="msg-1">selling cheese</div>'],
            },
        };

        const container = buildChannelChat('/chat_channel_types/trade');
        // initialize() kicks off the tab handler's restore() fire-and-forget;
        // it awaits chatHistoryPersistence.load(), which awaits storage.get()
        // — both still pending microtasks at this point, nothing has
        // resolved yet.
        chatHistoryExtender.initialize();

        // The deletion's own handler runs synchronously up to its first
        // await (see _handleMessageUpdated: `this.deletedIds?.add(...)` runs
        // before anything else), so calling it here — still inside the same
        // synchronous stretch initialize() ran in, before any microtask from
        // restore()'s load() has had a chance to run — reproduces the race:
        // purgeMessageById mutates `chatHistoryPersistence.tabs`, a different
        // object than the snapshot restore() is about to read from load().
        // Only the tombstone this handler adds to can stop that snapshot's
        // stale copy from being inserted regardless.
        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });
        await settle();

        expect(container.querySelector('.mwi-history-buffer').textContent).not.toContain('selling cheese');
    });

    test('deleting a still-live (not yet evicted) message flags it so eviction never stores it', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();
        expect(node.dataset.mwiMsgId).toBe('msg-1');

        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });
        expect(node.dataset.mwiSkipStore).toBe('1');
        // Still on screen — the game, not this script, decides whether a live node is removed.
        expect(container.contains(node)).toBe(true);

        await evict(container, node);
        await chatHistoryPersistence.flush();
        expect(storedTabs()).toEqual({});
        // The live-verified bug: for a non-author, non-moderator viewer the
        // game removes the node outright rather than redacting it in place —
        // and that removal reaches this handler exactly like an ordinary
        // eviction. Without the mwiSkipStore check in the removedNodes
        // branch, cloning it into the buffer put the deleted content right
        // back in front of a viewer the game just hid it from.
        expect(container.querySelector('.mwi-history-buffer').textContent).not.toContain('selling cheese');
    });

    test('a node removed before it was ever marked deleted is still kept out of the buffer (tombstone fallback)', async () => {
        // The narrow race Codex flagged alongside the resurrection bug: a
        // deletion can arrive for a node this handler's own
        // findLiveMessageNode lookup fails to find at that exact moment (the
        // id correlator had not tagged it yet, or the lookup simply loses a
        // timing race) — no mwiSkipStore is ever stamped on the node, only
        // the tombstone records the id. Simulated directly: the node's own
        // `data-mwi-msg-id` is hidden from findLiveMessageNode while the
        // deletion runs (so the marking loop cannot find it, exactly as a
        // missed lookup would look from the outside), then restored — the
        // node genuinely was msg-1 all along, this only hid *when* that
        // became visible to the marking loop.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();
        expect(node.dataset.mwiMsgId).toBe('msg-1');

        delete node.dataset.mwiMsgId;
        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });
        expect(node.dataset.mwiSkipStore).toBeUndefined();
        node.dataset.mwiMsgId = 'msg-1';

        await evict(container, node);
        await chatHistoryPersistence.flush();
        expect(container.querySelector('.mwi-history-buffer').textContent).not.toContain('selling cheese');
        expect(storedTabs()).toEqual({});
    });

    test('a deletion arriving before its message has ever rendered still tags the node skip-store', async () => {
        // The order that matters: chat_message_received queues a pending
        // entry (isDeleted: false), then chat_message_updated marks that same
        // id deleted BEFORE any node for it has rendered — a real race, since
        // the DOM paint chat-history-extender observes is not synchronous
        // with the websocket handlers that process both events. Without
        // PendingMessageIds#markDeleted, the later claim() would hand back
        // the stale isDeleted: false entry and _tagMessageId would stamp a
        // bare id instead of skip-store.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });

        // The deletion arrives before the node has rendered at all.
        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });

        // Only now does the node actually render — the author's own view of
        // a message the game deleted moments after it was posted, say.
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();

        // The id stays too, so a moderator's undelete can still find this node
        expect(node.dataset.mwiMsgId).toBeDefined();
        expect(node.dataset.mwiSkipStore).toBe('1');
    });

    test('a node tagged skip-store this way stays untouched even after the deletion tombstone TTL expires', async () => {
        // The long-tail bug: the author's own view of a deleted message is
        // never removed by the game, so it can sit live for far longer than
        // DeletedMessageIds' 60-second TTL before it is finally evicted
        // (buffer capacity, say). The flag stamped directly on the node at
        // tag time must not depend on the tombstone still being there later.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();
        expect(node.dataset.mwiSkipStore).toBe('1');

        try {
            vi.setSystemTime(Date.now() + 61000);
            await evict(container, node);
            await chatHistoryPersistence.flush();
            expect(container.querySelector('.mwi-history-buffer').textContent).not.toContain('selling cheese');
            expect(storedTabs()).toEqual({});
        } finally {
            vi.useRealTimers();
        }
    });

    test('an undelete clears a still-pending entry too, not just a live node', async () => {
        // Codex's markDeleted/markUndeleted pairing: an id marked deleted
        // before it ever rendered must not stay permanently flagged if a
        // moderator undeletes it before the node renders either.
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });
        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: false },
        });

        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBe('msg-1');
        expect(node.dataset.mwiSkipStore).toBeUndefined();
    });

    test('an undelete clears the skip-store flag so a later eviction stores normally', async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();

        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: true },
        });
        await wsHandlers.chat_message_updated({
            message: { id: 'msg-1', chan: '/chat_channel_types/trade', isDeleted: false },
        });
        expect(node.dataset.mwiSkipStore).toBeUndefined();

        await evict(container, node);
        await chatHistoryPersistence.flush();
        const tabKey = tabKeyForChannel('/chat_channel_types/trade');
        expect(storedTabs()[tabKey][0]).toContain('selling cheese');
    });

    test('a message already on screen when the handler attaches is stored with its id, and a deletion purges it', async () => {
        // The shared observer is not ready yet, so initialize() registers the
        // socket listeners but attaches to nothing: the id arrives first, and
        // the node is already rendered when the catch-up attach runs.
        observerReady.domReady = false;
        const container = buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-early', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        const node = makeMessage('Alice', 'selling cheese');
        container.appendChild(node);

        for (const handler of observerReady.handlers) handler.callback();
        await settle();
        expect(node.dataset.mwiMsgId).toBe('msg-early');

        await chatHistoryPersistence.flush();
        const tabKey = tabKeyForChannel('/chat_channel_types/trade');
        expect(storedTabs()[tabKey][0]).toContain('data-mwi-msg-id="msg-early"');

        await wsHandlers.chat_message_updated({
            message: { id: 'msg-early', chan: '/chat_channel_types/trade', isDeleted: true },
        });
        await chatHistoryPersistence.flush();
        expect(storedTabs()[tabKey]).toBeUndefined();
    });

    test("a tab's backlog rendered on a switch is tagged with the ids queued while it was closed", async () => {
        const container = buildChannelChat('/chat_channel_types/trade');
        const strip = document.querySelector('.Chat_tabsComponentContainer__x');
        const party = document.createElement('button');
        party.setAttribute('role', 'tab');
        party.setAttribute('data-mention-channel', '/chat_channel_types/party');
        party.setAttribute('aria-selected', 'false');
        party.textContent = 'party';
        strip.appendChild(party);
        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-party', chan: '/chat_channel_types/party', sName: 'Alice', m: 'ready for the run' },
        });

        // Switch to Party: the game renders its backlog into the same pane.
        strip
            .querySelector('[data-mention-channel="/chat_channel_types/trade"]')
            .setAttribute('aria-selected', 'false');
        party.setAttribute('aria-selected', 'true');
        const node = makeMessage('Alice', 'ready for the run');
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBe('msg-party');
        await chatHistoryPersistence.flush();
        const tabKey = tabKeyForChannel('/chat_channel_types/party');
        expect(db.settings[STORAGE_KEY].tabs[tabKey][0]).toContain('data-mwi-msg-id="msg-party"');
    });

    test('a deletion for a message never seen (already off disk, or from before this build) does not throw', async () => {
        buildChannelChat('/chat_channel_types/trade');
        chatHistoryExtender.initialize();
        await settle();

        await expect(
            wsHandlers.chat_message_updated({
                message: { id: 'msg-nonexistent', chan: '/chat_channel_types/trade', isDeleted: true },
            })
        ).resolves.not.toThrow();
    });

    test('malformed chat_message_updated payloads are ignored, not thrown', async () => {
        chatHistoryExtender.initialize();
        await settle();

        await expect(wsHandlers.chat_message_updated({})).resolves.not.toThrow();
        await expect(wsHandlers.chat_message_updated({ message: {} })).resolves.not.toThrow();
    });
});

describe('chat-history-extender: refill after a failed read', () => {
    const TRADE = '/chat_channel_types/trade';
    const GLOBAL = '/chat_channel_types/general';
    const tradeKey = tabKeyForChannel(TRADE);
    const globalKey = tabKeyForChannel(GLOBAL);

    /** Two chat panes, one per tab; `select` decides which tab the strip names. */
    function buildTwoTabChat() {
        document.body.innerHTML =
            '<div id="root"><div class="Chat_tabsComponentContainer__x"></div>' +
            '<div id="panel-trade"></div><div id="panel-general"></div></div>';
        const strip = document.querySelector('.Chat_tabsComponentContainer__x');
        const buttons = {};
        for (const [chan, panel] of [
            [TRADE, 'panel-trade'],
            [GLOBAL, 'panel-general'],
        ]) {
            const button = document.createElement('button');
            button.setAttribute('role', 'tab');
            button.setAttribute('data-mention-channel', chan);
            button.setAttribute('aria-controls', panel);
            button.textContent = chan.split('/').pop();
            strip.appendChild(button);
            buttons[chan] = button;
        }
        const mount = (panel) => {
            const container = document.createElement('div');
            container.className = 'ChatHistory_chatHistory__abc';
            document.getElementById(panel).appendChild(container);
            return container;
        };
        const select = (chan) => {
            for (const [c, b] of Object.entries(buttons)) b.setAttribute('aria-selected', String(c === chan));
        };
        return { mount, select };
    }

    const line = (id, text) => `<div class="ChatMessage_chatMessage__x" data-mwi-msg-id="${id}">${text}</div>`;

    async function settle() {
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
    }

    /** Fire the observer callback for a newly mounted container, as the game's render would. */
    function attach(container) {
        observerReady.handlers.forEach((h) => h.callback());
        return container;
    }

    beforeEach(() => {
        settingValues.chatHistoryExtender = true;
        settingValues.chatHistoryExtender_maxHistory = null;
        observerReady.handlers = [];
        observerReady.domReady = true;
        db.settings = {
            [STORAGE_KEY]: {
                v: 1,
                savedAt: 1,
                tabs: { [tradeKey]: [line('t1', 'trade one')], [globalKey]: [line('g1', 'global one')] },
            },
        };
        db.failReads = true;
    });

    afterEach(async () => {
        await chatHistoryExtender.disable();
        chatHistoryPersistence.reset();
        db.failReads = false;
        document.body.innerHTML = '';
    });

    const count = (container, text) => container.textContent.split(text).length - 1;

    test('a tab mounted during an outage is filled, once, when a later tab reads successfully', async () => {
        const { mount, select } = buildTwoTabChat();
        select(TRADE);
        const a = mount('panel-trade');
        chatHistoryExtender.initialize();
        attach(a);
        await settle();
        expect(a.textContent).not.toContain('trade one');

        db.failReads = false;
        select(GLOBAL);
        const b = mount('panel-general');
        attach(b);
        await settle();

        expect(count(b, 'global one')).toBe(1);
        expect(count(a, 'trade one')).toBe(1);
    });

    test('a read that succeeds for a deletion purge refills the tab, once', async () => {
        const { mount, select } = buildTwoTabChat();
        select(TRADE);
        const a = mount('panel-trade');
        chatHistoryExtender.initialize();
        attach(a);
        await settle();
        expect(a.textContent).not.toContain('trade one');

        db.failReads = false;
        await chatHistoryPersistence.purgeMessageById(tradeKey, 'unrelated');
        await settle();
        expect(count(a, 'trade one')).toBe(1);

        // A later successful read has nothing left to refill.
        select(GLOBAL);
        attach(mount('panel-general'));
        await settle();
        expect(count(a, 'trade one')).toBe(1);
    });

    test('a refilled tab does not duplicate a line it had already evicted into its buffer', async () => {
        const { mount, select } = buildTwoTabChat();
        select(TRADE);
        const a = mount('panel-trade');
        chatHistoryExtender.initialize();
        attach(a);
        await settle();
        const live = document.createElement('div');
        live.className = 'ChatMessage_chatMessage__x';
        live.textContent = 'trade one';
        a.appendChild(live);
        await settle();
        a.removeChild(live);
        await settle();
        expect(count(a, 'trade one')).toBe(1);

        db.failReads = false;
        select(GLOBAL);
        attach(mount('panel-general'));
        await settle();

        expect(count(a, 'trade one')).toBe(1);
    });

    test('a refill that lands after teardown renders nothing', async () => {
        const { mount, select } = buildTwoTabChat();
        select(TRADE);
        const a = mount('panel-trade');
        chatHistoryExtender.initialize();
        attach(a);
        await settle();

        db.failReads = false;
        select(GLOBAL);
        const b = mount('panel-general');
        attach(b);
        // B's read is in flight; the character switch tears everything down.
        await chatHistoryExtender.disable();
        await settle();

        expect(a.textContent).not.toContain('trade one');
        expect(b.textContent).not.toContain('global one');
    });
});

describe('chat-history-extender: a tab switch while the first read is in flight', () => {
    const PARTY = '/chat_channel_types/party';
    const TRADE = '/chat_channel_types/trade';
    const line = (id, text) => `<div class="ChatMessage_chatMessage__x" data-mwi-msg-id="${id}">${text}</div>`;

    async function settle() {
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
    }

    beforeEach(() => {
        settingValues.chatHistoryExtender = true;
        settingValues.chatHistoryExtender_maxHistory = null;
        observerReady.handlers = [];
        observerReady.domReady = true;
        db.failReads = false;
        db.settings = {
            [STORAGE_KEY]: {
                v: 1,
                savedAt: 1,
                tabs: { [tabKeyForChannel(PARTY)]: [line('p1', 'party secret')] },
                live: { [tabKeyForChannel(PARTY)]: 40 },
            },
            [TRADE_KEY]: { v: 1, savedAt: 1, tabs: { [tabKeyForChannel(TRADE)]: [line('t1', 'trade history')] } },
        };
    });

    afterEach(async () => {
        db.readGate = null;
        await chatHistoryExtender.disable();
        chatHistoryPersistence.reset();
        document.body.innerHTML = '';
    });

    /**
     * Open Party, then switch the one pane to Trade before the first read has come back.
     * @param {boolean} withLiveLine - Whether Trade's pane renders a line (a batch the handler sees)
     * @returns {Promise<Element>} The pane, once the read and its restores have landed
     */
    async function switchDuringRead(withLiveLine) {
        // One pane the game reuses for whichever tab is open, as it renders it.
        document.body.innerHTML = '<div id="root"><div class="Chat_tabsComponentContainer__x"></div></div>';
        const strip = document.querySelector('.Chat_tabsComponentContainer__x');
        const buttons = {};
        for (const chan of [PARTY, TRADE]) {
            const button = document.createElement('button');
            button.setAttribute('role', 'tab');
            button.setAttribute('data-mention-channel', chan);
            button.setAttribute('aria-selected', String(chan === PARTY));
            button.textContent = chan.split('/').pop();
            strip.appendChild(button);
            buttons[chan] = button;
        }
        const container = document.createElement('div');
        container.className = 'ChatHistory_chatHistory__abc';
        document.getElementById('root').appendChild(container);

        let release;
        db.readGate = new Promise((resolve) => {
            release = resolve;
        });
        chatHistoryExtender.initialize();
        await settle();

        buttons[PARTY].setAttribute('aria-selected', 'false');
        buttons[TRADE].setAttribute('aria-selected', 'true');
        if (withLiveLine) {
            const live = document.createElement('div');
            live.className = 'ChatMessage_chatMessage__x';
            live.textContent = 'a live trade line';
            container.appendChild(live);
        }
        await settle();

        db.readGate = null;
        release();
        await chatHistoryPersistence.load();
        await settle();
        return container;
    }

    test('the tab left behind does not draw its history into the tab switched to', async () => {
        const container = await switchDuringRead(true);
        const buffer = container.querySelector('.mwi-history-buffer').textContent;
        expect(buffer).toContain('trade history');
        expect(buffer).not.toContain('party secret');
        // Nor does it file Trade's live count as Party's, which would cut Party's stored history at the next cap.
        expect(chatHistoryPersistence.liveCountFor(tabKeyForChannel(PARTY))).toBe(40);
    });

    test('a switch to an empty pane, which no batch announces, does not draw the old tab either', async () => {
        const container = await switchDuringRead(false);
        expect(container.querySelector('.mwi-history-buffer').textContent).not.toContain('party secret');
        expect(chatHistoryPersistence.liveCountFor(tabKeyForChannel(PARTY))).toBe(40);
    });

    test('a tab the strip stops naming during the read still gets its history', async () => {
        document.body.innerHTML = '<div id="root"><div class="Chat_tabsComponentContainer__x"></div></div>';
        const strip = document.querySelector('.Chat_tabsComponentContainer__x');
        const button = document.createElement('button');
        button.setAttribute('role', 'tab');
        button.setAttribute('data-mention-channel', TRADE);
        button.setAttribute('aria-selected', 'true');
        button.textContent = 'trade';
        strip.appendChild(button);
        const container = document.createElement('div');
        container.className = 'ChatHistory_chatHistory__abc';
        document.getElementById('root').appendChild(container);

        let release;
        db.readGate = new Promise((resolve) => {
            release = resolve;
        });
        chatHistoryExtender.initialize();
        await settle();

        // The strip selects nothing while the read lands.
        button.setAttribute('aria-selected', 'false');
        container.appendChild(document.createElement('span'));
        await settle();

        db.readGate = null;
        release();
        await chatHistoryPersistence.load();
        await settle();

        expect(container.querySelector('.mwi-history-buffer').textContent).toContain('trade history');
    });
});

/**
 * The leaderboard rank badge is a span the badge module inserts right after a line's
 * `CharacterName_name`, inside the game's clickable sender element: an icon and the rank as text.
 * Nothing on the line's own path may read it as part of the message.
 */
describe('chat-history-extender: a rank badge beside the sender name', () => {
    /**
     * Put a badge after a line's name element, the way leaderboard-rank-badges.js's `decorate` does.
     * @param {Element} line - A chat line
     * @param {number} rank
     * @returns {Element} The badge
     */
    function addBadge(line, rank) {
        const badge = document.createElement('span');
        badge.setAttribute('data-toolasha-rank-badge', 'gold');
        badge.title = `Milking · Standard rank ${rank} (3m ago)`;
        badge.innerHTML =
            '<svg viewBox="0 0 40 40" aria-hidden="true"><use href="/static/skills.svg#milking"></use></svg>';
        badge.appendChild(document.createTextNode(String(rank)));
        line.querySelector('[class*="CharacterName_name"]').insertAdjacentElement('afterend', badge);
        return badge;
    }

    function badgedLine(sender, text, rank = 12) {
        const el = document.createElement('div');
        el.className = 'ChatMessage_chatMessage__xyz';
        el.innerHTML =
            '<span>[12:00:00 PM] </span>' +
            '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
            '<div class="CharacterName_characterName__2FqyZ">' +
            `<div class="CharacterName_name__1amXp"><span>${sender}</span></div></div></span>` +
            `<span>: ${text}</span>`;
        addBadge(el, rank);
        return el;
    }

    async function settle() {
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
    }

    beforeEach(() => {
        settingValues.chatHistoryExtender = true;
        settingValues.chatHistoryExtender_maxHistory = null;
        observerReady.handlers = [];
        observerReady.domReady = true;
        db.settings = {};
        db.failReads = false;
    });

    afterEach(async () => {
        await chatHistoryExtender.disable();
        chatHistoryPersistence.reset();
        document.body.innerHTML = '';
    });

    test('a badged line is still tagged with its id, so a later deletion can find it', async () => {
        document.body.innerHTML = '<div id="root"><div class="Chat_tabsComponentContainer__x"></div></div>';
        const button = document.createElement('button');
        button.setAttribute('role', 'tab');
        button.setAttribute('data-mention-channel', '/chat_channel_types/trade');
        button.setAttribute('aria-selected', 'true');
        button.textContent = 'trade';
        document.querySelector('.Chat_tabsComponentContainer__x').appendChild(button);
        const container = document.createElement('div');
        container.className = 'ChatHistory_chatHistory__abc';
        document.getElementById('root').appendChild(container);

        chatHistoryExtender.initialize();
        await settle();

        wsHandlers.chat_message_received({
            message: { id: 'msg-badge', chan: '/chat_channel_types/trade', sName: 'Alice', m: 'selling cheese' },
        });
        // The badge is already there when the extender sees the line: the shared observer that draws it was
        // created first, so its callback runs first for the same insertion
        const node = badgedLine('Alice', 'selling cheese');
        container.appendChild(node);
        await settle();

        expect(node.dataset.mwiMsgId).toBe('msg-badge');
    });

    test('hydration stops walking the fiber tree once every game element is found', () => {
        const container = buildChatContainer();
        const message = badgedLine('Alice', 'hi');
        container.appendChild(message);
        const sender = message.querySelector('[class*="ChatMessage_name"]');
        const nodes = [message, ...message.querySelectorAll('*')].filter(
            (el) => !el.closest('[data-toolasha-rank-badge]')
        );

        // A fiber for every game element, none for the badge: it is not React's
        const describeNode = (el) => ({
            stateNode: el,
            props: el === sender ? { onClick: vi.fn() } : {},
            children: [...el.children].filter((child) => nodes.includes(child)).map((child) => describeNode(child)),
        });
        const visitedAfter = vi.fn();
        const rootFiber = installFiberTree({
            stateNode: document.getElementById('root'),
            children: [{ stateNode: container, children: [describeNode(message)] }],
        });
        // The rest of the game's tree, reached only after the chat line's own fibers
        const deepest = (fiber) => (fiber.child ? deepest(fiber.child) : fiber);
        const tail = deepest(rootFiber);
        Object.defineProperty(tail, 'child', {
            get: () => ({
                get stateNode() {
                    visitedAfter();
                    return null;
                },
                child: null,
                sibling: null,
            }),
        });

        chatHistoryExtender.initialize();

        expect(sender.hasAttribute('data-mwi-uid')).toBe(true);
        expect(visitedAfter, 'the walk went on through the whole tree looking for the badge').not.toHaveBeenCalled();
    });

    test('a click on the badge of an evicted line opens the sender profile', async () => {
        const container = buildChatContainer();
        const message = badgedLine('Alice', 'hi');
        container.appendChild(message);
        const sender = message.querySelector('[class*="ChatMessage_name"]');
        const onClick = vi.fn();
        profile.openPlayerProfile.mockClear();
        installFiberTree({
            stateNode: document.getElementById('root'),
            children: [
                {
                    stateNode: container,
                    children: [{ stateNode: message, children: [{ stateNode: sender, props: { onClick } }] }],
                },
            ],
        });

        chatHistoryExtender.initialize();
        container.removeChild(message);
        await settle();

        const badge = container.querySelector('.mwi-history-buffer [data-toolasha-rank-badge]');
        expect(badge).not.toBeNull();
        badge.querySelector('use').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(onClick).not.toHaveBeenCalled();
        expect(profile.openPlayerProfile).toHaveBeenCalledWith('Alice', { logPrefix: 'ChatHistoryPersistence' });
    });
});

describe('liveBoundary', () => {
    test('an oldest live line missing from the store bounds at the next live line that is stored', () => {
        const stored = ['[1/2 10:00:00] a: old', '[1/2 10:05:00] b: live two', '[1/2 10:06:00] c: deleted later'];
        // The first live line was deleted and never stored; the second one is
        const live = ['[1/2 10:04:00] x: gone', '[1/2 10:05:00] b: live two'];
        expect(liveBoundary(stored, live)).toBe(2);
    });

    test('no stored live line at all leaves the boundary unknown', () => {
        expect(liveBoundary(['[1/2 10:00:00] a: old'], ['[1/2 10:04:00] x: gone'])).toBe(-1);
    });
});

// One game tab: it writes every record itself. The writer locks are tested in chat-history-writer.test.js.
vi.mock('./chat-history-writer.js', async (importOriginal) => ({
    ...(await importOriginal()),
    defaultWriterEnvironment: () => null,
}));
