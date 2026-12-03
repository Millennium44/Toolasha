import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';

let clock = 0;

/** A freshly loaded module, so its last-boundary stamp starts at the mocked clock */
async function load() {
    vi.resetModules();
    return import('./yield-to-browser.js');
}

describe('yieldToBrowser', () => {
    let boundaries;
    let schedulerYields;

    beforeEach(() => {
        clock = 1000;
        boundaries = 0;
        schedulerYields = 0;
        vi.stubGlobal('performance', { now: () => clock });
        vi.stubGlobal(
            'MessageChannel',
            class {
                constructor() {
                    this.port1 = { onmessage: null, close() {} };
                    this.port2 = {
                        close() {},
                        postMessage: () => {
                            boundaries += 1;
                            queueMicrotask(() => this.port1.onmessage?.());
                        },
                    };
                }
            }
        );
        vi.stubGlobal('scheduler', {
            yield: () => {
                schedulerYields += 1;
                return Promise.resolve();
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('a short chain stays on scheduler.yield', async () => {
        const { yieldToBrowser } = await load();
        for (let i = 0; i < 3; i++) {
            clock += 12;
            await yieldToBrowser();
        }
        expect(schedulerYields).toBe(3);
        expect(boundaries).toBe(0);
    });

    test('a long chain of scheduler.yield takes a real boundary at least every 40 ms of wall time', async () => {
        const { yieldToBrowser, BOUNDARY_INTERVAL_MS } = await load();
        let lastBoundary = clock;
        let longest = 0;
        for (let i = 0; i < 100; i++) {
            clock += 12;
            const before = boundaries;
            await yieldToBrowser();
            if (boundaries > before) {
                longest = Math.max(longest, clock - lastBoundary);
                lastBoundary = clock;
            }
        }
        expect(boundaries).toBeGreaterThan(0);
        expect(longest).toBeLessThanOrEqual(BOUNDARY_INTERVAL_MS + 12);
        expect(schedulerYields).toBeGreaterThan(boundaries);
    });

    test('a boundary resets the interval', async () => {
        const { yieldToBrowser } = await load();
        clock += 50;
        await yieldToBrowser();
        expect(boundaries).toBe(1);
        clock += 12;
        await yieldToBrowser();
        expect(boundaries).toBe(1);
        expect(schedulerYields).toBe(1);
    });

    test('without scheduler.yield every yield is a real task boundary', async () => {
        vi.stubGlobal('scheduler', undefined);
        const { yieldToBrowser } = await load();
        await yieldToBrowser();
        await yieldToBrowser();
        expect(boundaries).toBe(2);
    });

    test('without MessageChannel the timer settles the boundary', async () => {
        vi.stubGlobal('MessageChannel', undefined);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const { yieldToBrowser } = await load();
            clock += 50;
            const pending = yieldToBrowser();
            await vi.advanceTimersByTimeAsync(0);
            await pending;
            expect(boundaries).toBe(0);
            expect(schedulerYields).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});
