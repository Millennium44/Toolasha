/** @vitest-environment happy-dom
 *
 * How often the DPS graph's sampler writes its saved series, counted on the real storage module over a fake database.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

import { createFakeDb } from '../../__fixtures__/fake-idb.js';

const opts = vi.hoisted(() => ({ breakdown: null }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => key === 'combatDpsGraph' || key === 'combatSessionRestore' },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('./damage-tracker.js', () => ({
    HIT_TAPE_MS: 60_000,
    recentHits: () => [],
    damageBreakdown: () => opts.breakdown,
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { isBossMonster: () => false, getCurrentCharacterId: () => 7 },
}));

const { default: storage } = await import('../../core/storage.js');
const { startDpsSampler, stopDpsSampler, _resetDpsGraph } = await import('./dps-graph.js');

const KEY = 'toolasha_local_liveGraph_7';
const reading = (sessionId, damage) => ({
    sessionId,
    startedAt: sessionId,
    players: damage === null ? [] : [{ index: '0', name: 'Abe', damage }],
});

let fake;
let writes;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000_000);
    fake = createFakeDb({});
    writes = 0;
    const transaction = fake.db.transaction;
    fake.db.transaction = (stores, mode) => {
        if (mode === 'readwrite') writes += 1;
        return transaction(stores, mode);
    };
    storage.db = fake.db;
});

afterEach(() => {
    _resetDpsGraph();
    stopDpsSampler();
    storage.db = null;
    vi.useRealTimers();
});

async function start() {
    startDpsSampler();
    await vi.advanceTimersByTimeAsync(0);
}

describe('writes of the saved DPS series', () => {
    test('nothing is written, and a saved run is not replaced, before anyone has damage', async () => {
        fake.data.set(KEY, { sessionId: 42 });
        // What the tracker reports after startup: a fresh run stamped with the clock, and no players
        opts.breakdown = reading(4_999_000, null);
        await start();

        await vi.advanceTimersByTimeAsync(60_000);

        expect(writes).toBe(0);
        expect(fake.data.get(KEY)).toEqual({ sessionId: 42 });
    });

    test('damage counted before the tracker knows its run never replaces the saved run', async () => {
        fake.data.set(KEY, { sessionId: 42 });
        opts.breakdown = { ...reading(4_999_000, 700), undecided: true };
        await start();
        await vi.advanceTimersByTimeAsync(20_000);
        window.dispatchEvent(new Event('pagehide'));
        await vi.advanceTimersByTimeAsync(0);

        expect(writes).toBe(0);
        expect(fake.data.get(KEY)).toEqual({ sessionId: 42 });

        // The first battle names the run, and it is saved from there on
        opts.breakdown = reading(4_999_000, 900);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(fake.data.get(KEY).series.totals).toEqual({ 0: 900 });
    });

    test('a run is written once when it stops moving, and again when damage moves', async () => {
        opts.breakdown = reading(1000, 500);
        await start();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(writes).toBe(1);

        opts.breakdown = reading(1000, 900);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(writes).toBe(2);
        expect(fake.data.get(KEY).series.totals).toEqual({ 0: 900 });
    });

    test('a write that did not land is made again', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        fake.holds.refuse = true;
        opts.breakdown = reading(1000, 500);
        await start();
        await vi.advanceTimersByTimeAsync(11_000);
        expect(fake.data.has(KEY)).toBe(false);

        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(20_000);

        expect(fake.data.get(KEY).series.totals).toEqual({ 0: 500 });
        error.mockRestore();
    });
});
