/** @vitest-environment happy-dom
 *
 * The pop-out chat window is a separate self-contained document (window.open with its own
 * inline <script>), so its runtime can't be imported and unit-tested directly. What we can
 * check from here is what PopOutChat._buildPopoutHTML() produces: that the clickable-name
 * behavior reuses chat-profile-link.js's exact ANNOUNCE_RE/VALID_NAME_RE (not a hand
 * duplicated copy), that the supporting CSS/JS made it into the template, and that the
 * interpolation didn't produce broken JavaScript.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const popoutSettings = vi.hoisted(() => ({ timeFormat: '24hour' }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, def) => (key === 'market_listingTimeFormat' ? popoutSettings.timeFormat : def),
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => 'Tester' } }));
const wsState = vi.hoisted(() => ({ on: [], off: [] }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => wsState.on.push([event, handler]),
        off: (event, handler) => wsState.off.push([event, handler]),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
const blockState = vi.hoisted(() => ({ blockedNames: new Set(), blockedIds: new Set() }));
vi.mock('./chat-block-list.js', () => ({
    chatBlockList: {
        isBlocked: (name, id) =>
            blockState.blockedNames.has(name) || (id != null && blockState.blockedIds.has(String(id))),
    },
}));

const viewportState = vi.hoisted(() => ({ stop: null, calls: [] }));
vi.mock('../../utils/visual-viewport.js', () => ({
    initVisualViewportTracking: (options) => {
        viewportState.calls.push(options);
        viewportState.stop = vi.fn();
        return viewportState.stop;
    },
}));

const { PopOutChat, buildPopoutWindowFeatures, POPOUT_GEOMETRY_KEY } = await import('./pop-out-chat.js');
const { ANNOUNCE_RE, KICK_RE, PARTY_RE, UPGRADE_RE, VALID_NAME_RE, getProfileLinkNames } =
    await import('./chat-profile-link.js');

describe('pop-out chat window: clickable names', () => {
    test('embeds the exact ANNOUNCE_RE and VALID_NAME_RE from chat-profile-link.js', () => {
        const html = new PopOutChat()._buildPopoutHTML();
        expect(html).toContain(`const ANNOUNCE_RE = ${ANNOUNCE_RE};`);
        expect(html).toContain(`const VALID_NAME_RE = ${VALID_NAME_RE};`);
    });

    test('embeds the kick/upgrade/party regexes and the shared getProfileLinkNames logic (not a duplicate)', () => {
        const html = new PopOutChat()._buildPopoutHTML();
        expect(html).toContain(`const KICK_RE = ${KICK_RE};`);
        expect(html).toContain(`const UPGRADE_RE = ${UPGRADE_RE};`);
        expect(html).toContain(`const PARTY_RE = ${PARTY_RE};`);
        expect(html).toContain(`const getProfileLinkNames = ${getProfileLinkNames.toString()};`);
        // The two-name kick case is wrapped by the shared announcement-linkifier
        expect(html).toContain('function appendAnnouncementText(textEl, text, paneObj)');
    });

    test('wires up the clickable-name CSS and the shared fill helper', () => {
        const html = new PopOutChat()._buildPopoutHTML();
        expect(html).toContain('.msg-name-link');
        expect(html).toContain('function fillProfileCommand(paneObj, name)');
        // Both the regular sender name and the system-announcement name reuse the helper
        expect(html).toContain('fillProfileCommand(paneObj, msg.sName)');
    });

    test("carries its own select-option contrast rule — the game page's injected one cannot reach this document", () => {
        const html = new PopOutChat()._buildPopoutHTML();
        // The selects carry the shared class, but this window is its own
        // document: without a local rule, Firefox's native dropdown popup
        // still renders their options light-on-white
        expect(html).toContain('toolasha-select');
        expect(html).toMatch(/\.toolasha-select option \{[^}]*background-color[^}]*\}/);
    });

    test('the generated inner <script> is syntactically valid JavaScript', () => {
        const html = new PopOutChat()._buildPopoutHTML();
        const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
        // Throws a SyntaxError if the regex/name interpolation broke the script. It is never
        // invoked, so this needs none of the popout's runtime globals (BroadcastChannel, DOM).
        expect(() => new Function(script)).not.toThrow();
    });
});

/**
 * BroadcastChannel is shared by every same-origin tab, not scoped per tab or per pop-out
 * window. A second game tab (a second character logged in in another browser tab, common
 * in this genre) runs its own PopOutChat instance on the same two channel names. Without
 * an instance id, that second tab's _onSendChannelMessage would answer the first tab's
 * pop-out handshake and execute sends meant for the first tab's character. These tests
 * exercise the instance-id guard directly (relayChannel/sendChannel are replaced with
 * plain spies — a real BroadcastChannel would fan the same behavior out across instances,
 * which is exactly the bug being guarded against).
 */
describe('pop-out chat window: cross-tab isolation', () => {
    test("_relayPost tags every outgoing message with this tab's pop-out instance id", () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };
        chat.popoutInstanceId = 'tab-a-instance';

        chat._relayPost({ type: 'ping' });

        expect(chat.relayChannel.postMessage).toHaveBeenCalledWith({ type: 'ping', instanceId: 'tab-a-instance' });
    });

    test("ignores a send-channel message tagged with a different tab's instance id", () => {
        const chat = new PopOutChat();
        chat.popoutInstanceId = 'tab-a-instance';
        chat._sendInit = vi.fn();
        chat._executeSend = vi.fn();

        // A second game tab's pop-out sent this (its own, different, instance id).
        chat._onSendChannelMessage({ type: 'ready', instanceId: 'tab-b-instance' });
        chat._onSendChannelMessage({
            type: 'send',
            channel: '/chat_channel_types/general',
            text: 'hi',
            instanceId: 'tab-b-instance',
        });

        expect(chat._sendInit).not.toHaveBeenCalled();
        expect(chat._executeSend).not.toHaveBeenCalled();
    });

    test("handles a send-channel message tagged with this tab's own instance id", () => {
        const chat = new PopOutChat();
        chat.popoutInstanceId = 'tab-a-instance';
        chat._sendInit = vi.fn();
        chat._executeSend = vi.fn();

        chat._onSendChannelMessage({ type: 'ready', instanceId: 'tab-a-instance' });
        chat._onSendChannelMessage({
            type: 'send',
            channel: '/chat_channel_types/general',
            text: 'hi',
            instanceId: 'tab-a-instance',
        });

        expect(chat._sendInit).toHaveBeenCalledTimes(1);
        expect(chat._executeSend).toHaveBeenCalledWith('/chat_channel_types/general', 'hi');
    });

    test('ignores send-channel messages entirely before this tab has opened its own pop-out', () => {
        const chat = new PopOutChat();
        chat.popoutInstanceId = null;
        chat._sendInit = vi.fn();

        chat._onSendChannelMessage({ type: 'ready', instanceId: 'anything' });

        expect(chat._sendInit).not.toHaveBeenCalled();
    });

    test("the generated pop-out script embeds this tab's instance id and stamps it on every outgoing message", () => {
        const chat = new PopOutChat();
        chat.popoutInstanceId = 'tab-a-instance';

        const html = chat._buildPopoutHTML();

        expect(html).toContain(`const INSTANCE_ID = 'tab-a-instance';`);
        expect(html).toContain(`sendCh.postMessage({ type: 'ready', instanceId: INSTANCE_ID });`);
        expect(html).toContain('instanceId: INSTANCE_ID });');
        expect(html).toContain('if (data.instanceId !== INSTANCE_ID) return;');
    });
});

describe('pop-out chat window: remembered size and position', () => {
    test('with no saved geometry, falls back to the fixed default size and no position', () => {
        expect(buildPopoutWindowFeatures(null, { availWidth: 1920, availHeight: 1080 })).toBe(
            'width=960,height=720,resizable=yes'
        );
    });

    test('restores a saved size and position that fits on screen', () => {
        const features = buildPopoutWindowFeatures(
            { width: 700, height: 500, left: 200, top: 100 },
            { availWidth: 1920, availHeight: 1080 }
        );
        expect(features).toBe('width=700,height=500,resizable=yes,left=200,top=100');
    });

    test('still caps a saved size that is absurdly larger than the current screen', () => {
        // Size is the only thing still bounded (to a generous multiple of the primary
        // screen), since a corrupted saved value could otherwise produce an unusable window.
        const features = buildPopoutWindowFeatures(
            { width: 30000, height: 20000, left: 0, top: 0 },
            { availWidth: 1280, availHeight: 800 }
        );
        // 1280*2=2560, 800*2=1600
        expect(features).toBe('width=2560,height=1600,resizable=yes,left=0,top=0');
    });

    test('never shrinks below a sane minimum even if a bad value was saved', () => {
        const features = buildPopoutWindowFeatures(
            { width: 10, height: 10, left: 0, top: 0 },
            { availWidth: 1920, availHeight: 1080 }
        );
        expect(features).toBe('width=320,height=240,resizable=yes,left=0,top=0');
    });

    test('passes a saved position through verbatim, even far beyond the primary screen', () => {
        // This is what a pop-out placed on a second monitor to the right of/below the
        // primary looks like: coordinates well past the primary screen's availWidth/Height.
        // Firefox has no Window Management API to tell a real second monitor apart from a
        // bogus position, so position is no longer clamped to the primary screen at all.
        const features = buildPopoutWindowFeatures(
            { width: 700, height: 500, left: 5000, top: 5000 },
            { availWidth: 1920, availHeight: 1080 }
        );
        expect(features).toBe('width=700,height=500,resizable=yes,left=5000,top=5000');
    });

    test('passes a negative saved position through verbatim (a monitor above/left of primary)', () => {
        const features = buildPopoutWindowFeatures(
            { width: 700, height: 500, left: -1200, top: -300 },
            { availWidth: 1920, availHeight: 1080 }
        );
        expect(features).toBe('width=700,height=500,resizable=yes,left=-1200,top=-300');
    });

    test('ignores a malformed geometry object and falls back to defaults', () => {
        expect(buildPopoutWindowFeatures({ width: 'nope' }, { availWidth: 1920, availHeight: 1080 })).toBe(
            'width=960,height=720,resizable=yes'
        );
    });

    test('the generated pop-out script saves its own geometry under the shared key on resize and unload', () => {
        const chat = new PopOutChat();
        const html = chat._buildPopoutHTML();

        expect(html).toContain(`const GEOMETRY_KEY = '${POPOUT_GEOMETRY_KEY}';`);
        expect(html).toContain("window.addEventListener('resize'");
        expect(html).toContain("window.addEventListener('beforeunload', saveGeometry);");
        expect(html).toContain('localStorage.setItem(GEOMETRY_KEY');
    });
});

describe('pop-out chat window: _readSavedGeometry', () => {
    afterEach(() => {
        localStorage.removeItem(POPOUT_GEOMETRY_KEY);
    });

    test('returns null when nothing has been saved yet', () => {
        const chat = new PopOutChat();
        expect(chat._readSavedGeometry()).toBeNull();
    });

    test('returns the parsed geometry object when one is stored', () => {
        localStorage.setItem(POPOUT_GEOMETRY_KEY, JSON.stringify({ width: 800, height: 600, left: 10, top: 20 }));
        const chat = new PopOutChat();
        expect(chat._readSavedGeometry()).toEqual({ width: 800, height: 600, left: 10, top: 20 });
    });

    test('returns null instead of throwing on corrupted stored JSON', () => {
        localStorage.setItem(POPOUT_GEOMETRY_KEY, '{not json');
        const chat = new PopOutChat();
        expect(chat._readSavedGeometry()).toBeNull();
    });
});

describe('pop-out chat window: reset saved geometry (recovery affordance)', () => {
    afterEach(() => {
        localStorage.removeItem(POPOUT_GEOMETRY_KEY);
    });

    test('_resetSavedGeometry clears the saved geometry so the next open uses defaults', () => {
        localStorage.setItem(POPOUT_GEOMETRY_KEY, JSON.stringify({ width: 800, height: 600, left: 5000, top: 5000 }));
        const chat = new PopOutChat();

        chat._resetSavedGeometry();

        expect(chat._readSavedGeometry()).toBeNull();
        expect(localStorage.getItem(POPOUT_GEOMETRY_KEY)).toBeNull();
    });

    test('_resetSavedGeometry is a no-op, not a throw, when nothing was saved', () => {
        const chat = new PopOutChat();
        expect(() => chat._resetSavedGeometry()).not.toThrow();
    });

    test('injects a reset-position button next to the pop-out button', () => {
        document.body.innerHTML = `
            <div>
                <div class="Chat_tabsComponentContainer">
                    <button class="TabsComponent_expandCollapseButton">v</button>
                </div>
            </div>
        `;
        const chat = new PopOutChat();
        const outer = document.querySelector('.Chat_tabsComponentContainer').parentElement;

        chat._injectButton(outer);

        const popoutBtn = outer.querySelector('[data-mwi-popout-chat]');
        const resetBtn = outer.querySelector('[data-mwi-popout-chat-reset]');
        expect(popoutBtn).not.toBeNull();
        expect(resetBtn).not.toBeNull();
        // Sits right after the pop-out button, the least intrusive spot in that row.
        expect(popoutBtn.nextElementSibling).toBe(resetBtn);
    });

    test('clicking the reset button clears the saved geometry', () => {
        localStorage.setItem(POPOUT_GEOMETRY_KEY, JSON.stringify({ width: 800, height: 600, left: 5000, top: 5000 }));
        document.body.innerHTML = `
            <div>
                <div class="Chat_tabsComponentContainer">
                    <button class="TabsComponent_expandCollapseButton">v</button>
                </div>
            </div>
        `;
        const chat = new PopOutChat();
        const outer = document.querySelector('.Chat_tabsComponentContainer').parentElement;
        chat._injectButton(outer);

        outer.querySelector('[data-mwi-popout-chat-reset]').dispatchEvent(new MouseEvent('click', { bubbles: true }));

        expect(localStorage.getItem(POPOUT_GEOMETRY_KEY)).toBeNull();
    });
});

describe('pop-out chat window: blocked-message count', () => {
    afterEach(() => {
        blockState.blockedNames.clear();
        blockState.blockedIds.clear();
    });

    test('a sender blocked by character id is dropped under a name the block list does not hold', () => {
        // Blocked as 123; the line arrives under another name (a rename), as mention-tracker and chat history
        // already refuse it by id
        blockState.blockedIds.add('123');
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: {
                chan: '/chat_channel_types/general',
                cId: 123,
                sName: 'NewName',
                m: 'spam',
                isSystemMessage: false,
            },
        });

        expect(chat.blockedCount).toBe(1);
        expect(chat.messageBuffer.has('/chat_channel_types/general')).toBe(false);
    });

    test('the init snapshot leaves out a buffered line whose sender was blocked by id afterwards', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };
        chat._onChatMessage({
            message: {
                chan: '/chat_channel_types/general',
                cId: 77,
                sName: 'Renamed',
                m: 'hi',
                isSystemMessage: false,
            },
        });
        blockState.blockedIds.add('77');

        chat._sendInit();

        const init = chat.relayChannel.postMessage.mock.calls.map((c) => c[0]).find((m) => m.type === 'init');
        expect(init.messageBuffer['/chat_channel_types/general']).toEqual([]);
    });

    test('a blocked sender is dropped and bumps the count instead of buffering the message', () => {
        blockState.blockedNames.add('Griefer');
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: { chan: '/chat_channel_types/general', sName: 'Griefer', m: 'spam', isSystemMessage: false },
        });

        expect(chat.blockedCount).toBe(1);
        expect(chat.messageBuffer.has('/chat_channel_types/general')).toBe(false);
    });

    test('relays the running count to the pop-out each time a message is dropped', () => {
        blockState.blockedNames.add('Griefer');
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: { chan: '/chat_channel_types/general', sName: 'Griefer', m: 'spam', isSystemMessage: false },
        });
        chat._onChatMessage({
            message: { chan: '/chat_channel_types/general', sName: 'Griefer', m: 'more spam', isSystemMessage: false },
        });

        const calls = chat.relayChannel.postMessage.mock.calls.map((c) => c[0]);
        expect(calls).toContainEqual(expect.objectContaining({ type: 'blocked_count', count: 1 }));
        expect(calls).toContainEqual(expect.objectContaining({ type: 'blocked_count', count: 2 }));
    });

    test('a system message from a blocked name is never dropped (isSystem bypasses the block check)', () => {
        blockState.blockedNames.add('Griefer');
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: { chan: '/chat_channel_types/general', sName: 'Griefer', m: 'sys', isSystemMessage: true },
        });

        expect(chat.blockedCount).toBe(0);
        expect(chat.messageBuffer.has('/chat_channel_types/general')).toBe(true);
    });

    test('_sendInit includes the running blocked count', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };
        chat.blockedCount = 5;

        chat._sendInit();

        expect(chat.relayChannel.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'init', blockedCount: 5 })
        );
    });

    test('disable() resets the count for the next session', () => {
        const chat = new PopOutChat();
        chat.blockedCount = 7;
        chat.disable();
        expect(chat.blockedCount).toBe(0);
    });

    test('the generated pop-out script wires up the blocked-count display', () => {
        const chat = new PopOutChat();
        const html = chat._buildPopoutHTML();

        expect(html).toContain('id="blocked-count"');
        expect(html).toContain("data.type === 'blocked_count'");
        expect(html).toContain('function setBlockedCount(count)');
    });
});

/**
 * A September 2026 patch lets a player delete their own Trade/Recruit
 * messages, on top of the moderator deletion that already existed. It
 * arrives as `chat_message_updated`, carrying `{ id, chan, isDeleted }` for
 * the message it targets. The game-tab side purges its own `messageBuffer`
 * and relays a `chat_message_deleted` event; the pop-out window (a separate
 * document — see the file header) can only be exercised through the HTML its
 * embedded `<script>` produces, the same way the rest of this file does.
 */
describe('pop-out chat window: link placeholders in a message', () => {
    const skillLink = (skillHrid, skillLevel) => ({ linkType: '/chat_link_types/skill', skillHrid, skillLevel });

    test('each {{n}} becomes its link in place and is not repeated after the text', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: {
                id: '1',
                chan: '/chat_channel_types/general',
                sName: 'Seller',
                m: 'I am {{1}} and {{0}} too',
                isSystemMessage: false,
                linksMetadata: JSON.stringify([skillLink('/skills/magic', 80), skillLink('/skills/attack', 90)]),
            },
        });

        const [relayed] = chat.messageBuffer.get('/chat_channel_types/general');
        expect(relayed.m).toBe('I am [Attack Lv.90] and [Magic Lv.80] too');
        expect(relayed.renderedLinks).toEqual([]);
    });

    test('a link the text never names still trails the line, and a stray placeholder is dropped', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: {
                id: '2',
                chan: '/chat_channel_types/general',
                sName: 'Seller',
                m: 'look {{0}} {{5}}',
                isSystemMessage: false,
                linksMetadata: JSON.stringify([skillLink('/skills/magic', 80), skillLink('/skills/attack', 90)]),
            },
        });

        const [relayed] = chat.messageBuffer.get('/chat_channel_types/general');
        expect(relayed.m).toBe('look [Magic Lv.80] ');
        expect(relayed.renderedLinks).toEqual(['[Attack Lv.90]']);
    });
});

describe('pop-out chat window: chat_message_updated (deletion)', () => {
    test('id rides along on every resolved message, for later deletion to key on', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: { id: 'msg-1', chan: '/chat_channel_types/general', sName: 'Alice', m: 'hi' },
        });

        expect(chat.messageBuffer.get('/chat_channel_types/general')[0]).toMatchObject({ id: 'msg-1' });
        const relayed = chat.relayChannel.postMessage.mock.calls.map((c) => c[0]);
        expect(relayed).toContainEqual(expect.objectContaining({ id: 'msg-1' }));
    });

    test('a message that arrives already deleted is never buffered or relayed', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        chat._onChatMessage({
            message: {
                id: 'msg-1',
                chan: '/chat_channel_types/general',
                sName: 'Alice',
                m: 'hi',
                isDeleted: true,
            },
        });

        expect(chat.messageBuffer.has('/chat_channel_types/general')).toBe(false);
        expect(chat.relayChannel.postMessage).not.toHaveBeenCalled();
    });

    test('a deletion purges the matching buffered message and relays chat_message_deleted', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };
        chat._onChatMessage({
            message: { id: 'msg-1', chan: '/chat_channel_types/general', sName: 'Alice', m: 'hi' },
        });
        chat._onChatMessage({
            message: { id: 'msg-2', chan: '/chat_channel_types/general', sName: 'Bob', m: 'bye' },
        });
        chat.relayChannel.postMessage.mockClear();

        chat._onChatMessageUpdated({
            message: { id: 'msg-1', chan: '/chat_channel_types/general', isDeleted: true },
        });

        const remaining = chat.messageBuffer.get('/chat_channel_types/general');
        expect(remaining).toHaveLength(1);
        expect(remaining[0].id).toBe('msg-2');
        expect(chat.relayChannel.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'chat_message_deleted',
                channel: '/chat_channel_types/general',
                id: 'msg-1',
            })
        );
    });

    test('a deletion for an id not in the buffer still relays the event, without throwing', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        expect(() =>
            chat._onChatMessageUpdated({
                message: { id: 'msg-nonexistent', chan: '/chat_channel_types/general', isDeleted: true },
            })
        ).not.toThrow();
        expect(chat.relayChannel.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'chat_message_deleted' })
        );
    });

    test('an undelete is ignored — nothing to purge and nothing to restore', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };
        chat._onChatMessage({
            message: { id: 'msg-1', chan: '/chat_channel_types/general', sName: 'Alice', m: 'hi' },
        });
        chat.relayChannel.postMessage.mockClear();

        chat._onChatMessageUpdated({
            message: { id: 'msg-1', chan: '/chat_channel_types/general', isDeleted: false },
        });

        expect(chat.messageBuffer.get('/chat_channel_types/general')).toHaveLength(1);
        expect(chat.relayChannel.postMessage).not.toHaveBeenCalled();
    });

    test('malformed chat_message_updated payloads are ignored, not thrown', () => {
        const chat = new PopOutChat();
        chat.relayChannel = { postMessage: vi.fn() };

        expect(() => chat._onChatMessageUpdated({})).not.toThrow();
        expect(() => chat._onChatMessageUpdated({ message: {} })).not.toThrow();
        expect(() => chat._onChatMessageUpdated({ message: { isDeleted: true } })).not.toThrow();
        expect(chat.relayChannel.postMessage).not.toHaveBeenCalled();
    });

    test('disable() unregisters chat_message_updated alongside chat_message_received', () => {
        wsState.off = [];
        const chat = new PopOutChat();
        // Registration itself happens in initialize(), which also stands up
        // BroadcastChannel/domObserver plumbing this test does not need —
        // simulating just the two handlers initialize() would have assigned
        // is enough to exercise disable()'s teardown of both.
        const originalHandler = vi.fn();
        chat.wsHandler = originalHandler;
        chat.wsUpdateHandler = vi.fn();

        chat.disable();

        expect(wsState.off).toContainEqual(['chat_message_received', originalHandler]);
        expect(wsState.off.map(([event]) => event)).toContain('chat_message_updated');
    });

    test('the generated pop-out script drops a deleted message from the buffer and re-renders the pane', () => {
        const chat = new PopOutChat();
        const html = chat._buildPopoutHTML();

        expect(html).toContain("data.type === 'chat_message_deleted'");
        expect(html).toContain('refilterPane(p)');

        // Exercise the relay handler in isolation, the same way the file's other
        // "syntactically valid JavaScript" test does — without the popout's
        // BroadcastChannel/DOM runtime.
        const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
        expect(() => new Function(script)).not.toThrow();
    });
});

/**
 * The pop-out is a separate document, so `--toolasha-visual-viewport-height` has to be
 * published into it by this side. What is worth asserting is the lifecycle, not the layout:
 * happy-dom does no layout at all, so any test reading a height would pass with and without
 * the fix. So: the tracking starts when the window opens, and — the repo's recurring bug
 * class — it is torn down when the window goes away, both on the user closing it and on the
 * feature being disabled.
 */
describe('pop-out chat window: visual-viewport tracking lifecycle', () => {
    let openSpy;
    let fakePopout;
    let listeners;

    beforeEach(() => {
        viewportState.stop = null;
        viewportState.calls = [];
        listeners = new Map();
        fakePopout = {
            closed: false,
            focus: () => {},
            close: () => {
                fakePopout.closed = true;
            },
            document: { readyState: 'complete' },
            addEventListener: (type, fn) => listeners.set(type, fn),
            removeEventListener: (type) => listeners.delete(type),
        };
        openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopout);
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('starts tracking against the pop-out window and document once it has loaded', () => {
        const chat = new PopOutChat();
        chat._openPopout();

        expect(openSpy).toHaveBeenCalled();
        expect(viewportState.calls).toHaveLength(1);
        expect(viewportState.calls[0].windowRef).toBe(fakePopout);
        expect(viewportState.calls[0].documentRef).toBe(fakePopout.document);
    });

    test('stops tracking when the user closes the pop-out window', () => {
        const chat = new PopOutChat();
        chat._openPopout();
        const stop = viewportState.stop;
        expect(stop).toBeTypeOf('function');
        expect(stop).not.toHaveBeenCalled();

        // The pop-out document being torn down
        listeners.get('pagehide')();

        expect(stop).toHaveBeenCalledTimes(1);
    });

    test('stops tracking when the feature is disabled with a pop-out still open', () => {
        const chat = new PopOutChat();
        chat._openPopout();
        const stop = viewportState.stop;

        chat.disable();

        expect(stop).toHaveBeenCalledTimes(1);
        expect(chat.popoutViewportCleanup).toBeNull();
    });

    test('does not start tracking when the browser blocks the pop-out', () => {
        openSpy.mockReturnValue(null);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const chat = new PopOutChat();
        chat._openPopout();

        expect(viewportState.calls).toHaveLength(0);
    });
});

describe('pop-out chat window: time format is resolved before crossing into the generated script', () => {
    const originalDateTimeFormat = Intl.DateTimeFormat;

    afterEach(() => {
        Intl.DateTimeFormat = originalDateTimeFormat;
        popoutSettings.timeFormat = '24hour';
    });

    test("'24hour' interpolates a literal false", () => {
        popoutSettings.timeFormat = '24hour';
        const html = new PopOutChat()._buildPopoutHTML();
        expect(html).toContain('const use12Hour = false;');
    });

    test("'12hour' interpolates a literal true", () => {
        popoutSettings.timeFormat = '12hour';
        const html = new PopOutChat()._buildPopoutHTML();
        expect(html).toContain('const use12Hour = true;');
    });

    test(
        "'auto' is resolved to this device's own locale before the template string is built — " +
            "the generated script never sees the raw 'auto' string, which would otherwise silently " +
            'behave like 24-hour',
        () => {
            popoutSettings.timeFormat = 'auto';
            // A 12-hour locale: naively comparing the raw setting to '12hour' (as the old code did)
            // would always print false for 'auto', regardless of locale. Resolving it correctly
            // must print true here.
            // A real function, not an arrow: pop-out-chat.js resolves this through `new
            // Intl.DateTimeFormat(...)`, and `new` on an arrow function throws.
            // eslint-disable-next-line prefer-arrow-callback
            Intl.DateTimeFormat = vi.fn(function () {
                return { resolvedOptions: () => ({ hourCycle: 'h12', hour12: true }) };
            });

            const html = new PopOutChat()._buildPopoutHTML();

            expect(html).toContain('const use12Hour = true;');
            expect(html).not.toContain("'auto'");
            expect(html).not.toMatch(/use12Hour = ['"]/);
        }
    );
});

describe('pop-out chat window: a send never lands in another channel', () => {
    /** The game's chat panel: tabs, then the one input every tab shares */
    function mountChatPanel(tabs) {
        document.body.innerHTML = `
            <div class="GamePage_chatPanel__x">
                <div>${tabs.map((t) => `<button role="tab" ${t.channel ? `data-mention-channel="${t.channel}"` : ''}>${t.label}</button>`).join('')}</div>
                <div class="Chat_chatInputContainer__x"><input type="text" /></div>
            </div>`;
        const input = document.querySelector('input');
        const enters = [];
        input.addEventListener('keydown', (event) => enters.push({ key: event.key, value: input.value }));
        return { input, enters, buttons: [...document.querySelectorAll('button')] };
    }

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('a channel with no tab in the game sends nothing, rather than into the open tab', () => {
        const { input, enters } = mountChatPanel([{ label: 'General', channel: '/chat_channel_types/general' }]);
        const chat = new PopOutChat();

        chat._executeSend('/chat_channel_types/guild', 'guild secret');
        vi.advanceTimersByTime(500);

        expect(input.value).toBe('');
        expect(enters).toEqual([]);
    });

    test('a tab labelled in another language is found by its channel, then sent through', () => {
        const { input, enters, buttons } = mountChatPanel([
            { label: '综合', channel: '/chat_channel_types/general' },
            { label: '队伍', channel: '/chat_channel_types/party' },
        ]);
        const clicked = vi.fn();
        buttons[1].addEventListener('click', clicked);
        const chat = new PopOutChat();

        chat._executeSend('/chat_channel_types/party', ' hello party ');
        vi.advanceTimersByTime(500);

        expect(clicked).toHaveBeenCalledTimes(1);
        expect(enters).toEqual([{ key: 'Enter', value: 'hello party' }]);
        expect(input.value).toBe('hello party');
    });

    test('the English label still finds a tab that carries no channel attribute', () => {
        const { enters, buttons } = mountChatPanel([{ label: 'General' }, { label: 'Party3' }]);
        const clicked = vi.fn();
        buttons[1].addEventListener('click', clicked);
        const chat = new PopOutChat();

        chat._executeSend('/chat_channel_types/party', 'hi');
        vi.advanceTimersByTime(500);

        expect(clicked).toHaveBeenCalledTimes(1);
        expect(enters).toHaveLength(1);
    });
});

describe('pop-out chat window: custom regex filter', () => {
    test('a filter written with g or y flags keeps every matching message', () => {
        const script = new PopOutChat()._buildPopoutHTML().match(/<script>([\s\S]*?)<\/script>/)[1];
        const between = (from, to) => script.slice(script.indexOf(from), script.indexOf(to));
        const source = between('function buildCustomRegex', 'const relay  = new BroadcastChannel');
        const { buildCustomRegex, matchesFilter } = new Function(
            `${source}; return { buildCustomRegex, matchesFilter };`
        )();

        for (const typed of ['/buy/g', '/buy/gi', '/buy/y']) {
            const pane = { filterRegex: buildCustomRegex(typed) };
            const shown = ['buy a', 'buy b', 'buy c'].map((m) => matchesFilter(pane, { m }));
            expect(shown).toEqual([true, true, true]);
        }

        // Case is ignored only where the player wrote no flags or asked for it
        const matches = (typed) => buildCustomRegex(typed).test('buy');
        expect(['/BUY/g', '/BUY/gy', '/BUY/gi', '/BUY/'].map(matches)).toEqual([false, false, true, true]);
    });
});

describe('another script\u2019s tab in the strip', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('it is neither listed as a channel nor picked for a send', () => {
        document.body.innerHTML =
            '<div class="GamePage_chatPanel__a"><div class="Chat_tabsComponentContainer__b">' +
            '<button role="tab" class="tm-gn-tab">Guild Network</button>' +
            '<button role="tab">Guild</button></div></div>';
        const chat = new PopOutChat();
        const theirs = vi.fn();
        document.querySelector('.tm-gn-tab').addEventListener('click', theirs);

        expect(chat._getLiveChannels().map((c) => c.name)).toEqual(['Guild']);
        chat._executeSend('__label__/Guild Network', 'hi');
        expect(theirs).not.toHaveBeenCalled();
    });
});
