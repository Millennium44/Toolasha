/** @vitest-environment happy-dom
 *
 * The pop-out's own inline script, run here against the init message the game tab really sends: the panes are
 * drawn before it arrives, and the buffered backlog has to appear in them.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => 'Tester' } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('./chat-block-list.js', () => ({ chatBlockList: { isBlocked: () => false } }));

const { PopOutChat } = await import('./pop-out-chat.js');

describe('pop-out chat window: backlog on open', () => {
    test('lines that arrived before the window opened are shown in the first pane', () => {
        const chat = new PopOutChat();
        const posted = [];
        chat.relayChannel = { postMessage: (msg) => posted.push(msg), close: () => {} };
        const general = '/chat_channel_types/general';
        for (const [id, m] of [
            [1, 'first'],
            [2, 'first'],
            [3, 'third'],
        ]) {
            chat._onChatMessage({ message: { id, chan: general, sName: 'Bob', m, t: '2026-12-21T10:00:00Z' } });
        }
        chat.popoutInstanceId = 'me';

        const html = chat._buildPopoutHTML();
        document.body.innerHTML = html.match(/<body>([\s\S]*?)<script>/)[1];
        const channels = [];
        vi.stubGlobal(
            'BroadcastChannel',
            class {
                constructor() {
                    channels.push(this);
                }
                postMessage() {}
            }
        );
        vi.useFakeTimers();
        new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1])();

        posted.length = 0;
        chat._onSendChannelMessage({ type: 'ready', instanceId: 'me' });
        channels[0].onmessage({ data: posted.find((msg) => msg.type === 'init') });

        const lines = [...document.querySelectorAll('.pane-messages .msg-text')].map((el) => el.textContent);
        expect(lines).toEqual(['first', 'first', 'third']);
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });
});
