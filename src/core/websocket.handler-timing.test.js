/**
 * Per-handler `ws:<type>:<label>` rows, recorded beside the per-type `ws:<type>` row while the monitor measures.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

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

/** Stands in for a feature subscribing: its name, not `on`'s, must label the row */
function featureSubscribes(type, handler) {
    webSocketHook.on(type, handler);
}

const wsRows = () => [...performanceMonitor.getAllStats().keys()].filter((name) => name.startsWith('ws:')).sort();

beforeEach(() => {
    webSocketHook.messageHandlers.clear();
    webSocketHook.processedMessages.clear();
    webSocketHook.pendingClientData = null;
    performanceMonitor.reset();
    performanceMonitor.enabled = false;
});

afterEach(() => {
    performanceMonitor.enabled = false;
    performanceMonitor.reset();
});

describe('per-handler websocket rows', () => {
    test('while measuring, each handler gets a row labeled with the code that registered it', () => {
        featureSubscribes('timing_type', () => {});
        featureSubscribes('timing_type', () => {});
        performanceMonitor.enabled = true;

        webSocketHook.processMessage(msg('timing_type', { n: 1 }));

        const rows = wsRows();
        expect(rows).toContain('ws:timing_type');
        const handlerRows = rows.filter((name) => name.startsWith('ws:timing_type:'));
        expect(handlerRows).toHaveLength(1);
        // Both arrows were registered from the same function, so they share a row: the label is the site
        expect(handlerRows[0]).toMatch(/^ws:timing_type:featureSubscribes@\d+$/);
        expect(handlerRows[0]).not.toContain(':on@');
    });

    test('two features registering from different functions get different rows', () => {
        function featureA() {
            webSocketHook.on('timing_type', () => {});
        }
        function featureB() {
            webSocketHook.on('timing_type', () => {});
        }
        featureA();
        featureB();
        performanceMonitor.enabled = true;

        webSocketHook.processMessage(msg('timing_type', { n: 2 }));

        const handlerRows = wsRows().filter((name) => name.startsWith('ws:timing_type:'));
        expect(handlerRows).toHaveLength(2);
        expect(handlerRows.some((name) => name.includes(':featureA@'))).toBe(true);
        expect(handlerRows.some((name) => name.includes(':featureB@'))).toBe(true);
    });

    test('wildcard handlers get ws:*:<label> rows', () => {
        featureSubscribes('*', () => {});
        performanceMonitor.enabled = true;

        webSocketHook.processMessage(msg('anything', { n: 3 }));

        expect(wsRows().some((name) => /^ws:\*:featureSubscribes@\d+$/.test(name))).toBe(true);
    });

    test('a handler that throws still has its time recorded and does not stop the others', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const later = vi.fn();
        featureSubscribes('timing_type', () => {
            throw new Error('boom');
        });
        featureSubscribes('timing_type', later);
        performanceMonitor.enabled = true;

        webSocketHook.processMessage(msg('timing_type', { n: 4 }));

        expect(later).toHaveBeenCalled();
        expect(wsRows().some((name) => name.startsWith('ws:timing_type:'))).toBe(true);
        error.mockRestore();
    });

    test('while the monitor is off nothing is timed and no row exists', () => {
        const now = vi.spyOn(performance, 'now');
        // The content dedup reads the clock once per message on its own; per-handler timing must add nothing to that
        now.mockClear();
        webSocketHook.processMessage(msg('untimed_type', { n: 4 }));
        const baseline = now.mock.calls.length;

        const handler = vi.fn();
        featureSubscribes('timing_type', handler);
        now.mockClear();

        webSocketHook.processMessage(msg('timing_type', { n: 5 }));

        expect(handler).toHaveBeenCalledTimes(1);
        expect(now).toHaveBeenCalledTimes(baseline);
        expect(wsRows()).toEqual([]);
        now.mockRestore();
    });

    test('the call site is captured at on() time, never per message', () => {
        const site = vi.spyOn(performanceMonitor, 'registrationSite');
        featureSubscribes('timing_type', () => {});
        expect(site).toHaveBeenCalledTimes(1);
        performanceMonitor.enabled = true;

        webSocketHook.processMessage(msg('timing_type', { n: 6 }));
        webSocketHook.processMessage(msg('timing_type', { n: 7 }));

        expect(site).toHaveBeenCalledTimes(1);
        site.mockRestore();
    });

    test('handler rows are parts of their message row: left out of stall suspects, cleared by reset', () => {
        featureSubscribes('timing_type', () => {});
        performanceMonitor.enabled = true;
        webSocketHook.processMessage(msg('timing_type', { n: 8 }));

        expect(performanceMonitor.detailMetrics.size).toBe(1);
        expect([...performanceMonitor.detailMetrics][0]).toMatch(/^ws:timing_type:/);

        performanceMonitor.reset();
        expect(performanceMonitor.detailMetrics.size).toBe(0);
    });
});
