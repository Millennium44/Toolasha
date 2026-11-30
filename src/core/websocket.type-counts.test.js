/**
 * Messages dispatched per type, for the performance export. Always on: it does not depend on the monitor.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('./profile-manager.js', () => ({
    setCurrentProfile: vi.fn(),
    evidenceFromSharedProfile: vi.fn(() => null),
    noteSharedClassEvidence: vi.fn(),
}));

vi.mock('./storage.js', () => ({
    default: {
        getJSON: vi.fn(async () => []),
        setJSON: vi.fn(async () => {}),
    },
}));

const { default: webSocketHook } = await import('./websocket.js');
const { default: performanceMonitor } = await import('../utils/performance-monitor.js');

const msg = (type, extra = {}) => JSON.stringify({ type, ...extra });

beforeEach(() => {
    webSocketHook.messageHandlers.clear();
    webSocketHook.processedMessages.clear();
    webSocketHook.typeCounts.clear();
    performanceMonitor.enabled = false;
});

describe('per-type message counts', () => {
    test('count dispatched messages by type, most frequent first, with the monitor off', () => {
        webSocketHook.processMessage(msg('a_type', { n: 1 }));
        webSocketHook.processMessage(msg('b_type', { n: 1 }));
        webSocketHook.processMessage(msg('b_type', { n: 2 }));
        webSocketHook.processMessage(msg('b_type', { n: 3 }));

        expect(webSocketHook.getTypeCounts()).toEqual([
            { type: 'b_type', count: 3 },
            { type: 'a_type', count: 1 },
        ]);
    });

    test('a duplicate frame dropped by the dedup is not counted as dispatched', () => {
        const same = msg('dup_type', { n: 1 });
        webSocketHook.processMessage(same);
        webSocketHook.processMessage(same);

        expect(webSocketHook.getTypeCounts()).toEqual([{ type: 'dup_type', count: 1 }]);
    });

    test('a message with no usable type is left out, and the number of types is bounded', () => {
        webSocketHook.processMessage(JSON.stringify({ n: 1 }));
        for (let i = 0; i < 350; i++) webSocketHook.countMessageType(`t${i}`);

        expect(webSocketHook.getTypeCounts()).toHaveLength(300);
        webSocketHook.countMessageType('t0');
        expect(webSocketHook.typeCounts.get('t0')).toBe(2);
    });
});
