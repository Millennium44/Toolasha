import { describe, expect, test } from 'vitest';
import { askSyncWho, formatSyncWho, startSyncWhoResponder } from './sync-who.js';

/** An in-memory BroadcastChannel: a post reaches every other open channel of the same name */
function channelHub() {
    const open = new Set();
    return (name) => {
        const channel = {
            name,
            onmessage: null,
            postMessage(data) {
                for (const other of open) {
                    if (other !== channel && other.name === name) other.onmessage?.({ data: structuredClone(data) });
                }
            },
            close() {
                open.delete(channel);
            },
        };
        open.add(channel);
        return channel;
    };
}

describe('sync leader ask', () => {
    test('every tab answers, the asking tab included, and the leader is named', async () => {
        const createChannel = channelHub();
        const stops = [
            startSyncWhoResponder(() => ({ character: 'Alpha', isLeader: false, visible: 'visible' }), {
                createChannel,
                tabId: 'a',
            }),
            startSyncWhoResponder(() => ({ character: 'Beta', isLeader: true, visible: 'hidden' }), {
                createChannel,
                tabId: 'b',
            }),
        ];
        const answers = await askSyncWho({ createChannel, wait: async () => {} });
        expect(answers.map((answer) => answer.character).sort()).toEqual(['Alpha', 'Beta']);

        const text = formatSyncWho(answers, { selfId: 'a' });
        expect(text.split('\n')[0]).toBe('LEADER Beta [background]');
        expect(text).toContain('Alpha <- this tab');

        // A stopped tab no longer answers
        stops[1]();
        const after = await askSyncWho({ createChannel, wait: async () => {} });
        expect(after.map((answer) => answer.character)).toEqual(['Alpha']);
        stops[0]();
    });

    test('no answering leader says whether the lock is held elsewhere', () => {
        const answers = [{ tabId: 'a', character: 'Alpha', isLeader: false }];
        expect(formatSyncWho(answers, { locksHeld: 1 })).toContain('runs an older build');
        expect(formatSyncWho(answers, { locksHeld: 0 })).toContain('No tab leads sync right now.');
        expect(formatSyncWho(null)).toContain('no BroadcastChannel');
    });

    test('an answer for another ask is ignored', async () => {
        const createChannel = channelHub();
        const stray = createChannel('toolasha-sync-who');
        const pending = askSyncWho({
            createChannel,
            wait: async () => stray.postMessage({ type: 'answer', id: 'not-this-one', tabId: 'x', character: 'X' }),
        });
        expect(await pending).toEqual([]);
        stray.close();
    });
});
