/**
 * Uploads stop when devices hold different copies of the same alchemy sessions.
 *
 * Each device in turn pulls the gist, folds its copy with it, and uploads when that adds something, on its own
 * clock. The copies differ in attempts, saved costs, resume point, hand correction and in the offline stretches
 * they noted: one saw the gap and the other did not, or both saw it under other bounds. Runs the sync's real folds
 * and its real "is there anything to upload" check over seeded random devices.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async () => null,
        set: async () => true,
        delete: async () => true,
        getAll: async () => ({}),
        getAllKeys: async () => [],
        tryGet: async () => ({ found: false, value: null }),
        tryGetAllKeys: async () => [],
        listStores: async () => [],
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { on: () => {}, off: () => {}, getCurrentCharacterId: () => 'c1' },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback) => fallback },
}));

const { mergeForUpload, addsToRemote, exchangeBaseline } = await import('./sync-payload.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { createAlchemySessionStore } = await import('../alchemy/alchemy-session-store.js');
const { stableStringify } = await import('../../utils/stable-stringify.js');

createAlchemySessionStore('coinifySessions', 'CoinifyHistoryTracker');

const STORE = 'alchemyHistory';
const KEY = 'coinifySessionsRec_c1_2026-12-20';
const START = Date.UTC(2026, 11, 20, 12);
const HOUR = 3600_000;
const COIN = '/items/coin';

/** @param {number} seed @returns {() => number} A repeatable random source (mulberry32) */
function random(seed) {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** An upload of anything but this scope never folds: the test would pass without testing */
const payload = (rows) =>
    JSON.stringify({
        formatVersion: 1,
        exportedAt: new Date().toISOString(),
        syncScope: 'everything',
        stores: { [STORE]: { [KEY]: rows } },
    });
const rowsOf = (text) => JSON.parse(text).stores[STORE][KEY];
const content = (rows) => stableStringify([...rows].sort((a, b) => a.startTime - b.startTime));

/** One device's copy of session `index` */
function copyOf(rand, index) {
    const pick = (count) => Math.floor(rand() * count);
    const attempts = 50 + (index % 7) * 10 + [0, 0, 30][pick(3)];
    const seen = START + attempts * 100_000;
    const gap = (from, to, made) => ({
        from: START + from,
        to: START + to + pick(3) * 1000,
        totalAttempts: made + pick(2),
        totalCoinsEarned: 200 * made,
        results: {},
        catalystsUsed: {},
    });
    const session = {
        id: `coinify_${START + index}`,
        startTime: START + index,
        lastActivityTime: seen,
        inputItemHrid: '/items/log',
        totalAttempts: attempts,
        totalSuccesses: attempts / 2,
        totalCoinsEarned: 100 * attempts,
    };
    if (rand() < 0.6) {
        session.offlineGaps = [gap(1e6, 5e6, 10)];
        if (rand() < 0.3) session.offlineGaps.push(gap(6e6, 7e6, 5));
    }
    if (rand() < 0.5) {
        const units = attempts - (rand() < 0.3 ? 5 : 0);
        session.costs = { input: { units, cost: units * 10 }, catalysts: {} };
    }
    if (rand() < 0.6) {
        const moved = rand() < 0.3 ? 1 + pick(3) : 0;
        session.resumePoint = {
            actionId: 1,
            currentCount: attempts,
            at: seen,
            hrids: [COIN],
            stacks: [{ id: 1, itemHrid: COIN, count: 5 + moved }],
        };
        if (moved) session.resumePoint.movedAt = seen + moved;
    }
    if (rand() < 0.15) session.editedAt = START + 24 * HOUR * (1 + pick(2));
    return session;
}

/** Devices holding most of the same sessions, each on its own clock */
function devicesOf(rand, count) {
    const size = 1 + Math.floor(rand() * 6);
    return Array.from({ length: count }, () => {
        const rows = [];
        for (let i = 0; i < size; i++) if (i === 0 || rand() < 0.9) rows.push(copyOf(rand, i));
        return { rows, baseline: null, clockOff: Math.round((rand() - 0.5) * 52 * HOUR) };
    });
}

afterEach(() => vi.useRealTimers());

describe('alchemy sessions held differently by several devices', () => {
    test.each([2, 3, 4])('%i devices stop uploading and end alike, whoever starts', (count) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const registration = mergeForKey(STORE, KEY);
        const { merge } = registration;
        let differing = 0;
        registration.merge = (a, b, context) => {
            const held = new Map(a.map((row) => [row.id, stableStringify(row)]));
            differing += b.filter((row) => held.has(row.id) && held.get(row.id) !== stableStringify(row)).length;
            return merge(a, b, context);
        };
        try {
            for (let seed = 1; seed <= 12; seed++) {
                const devices = devicesOf(random(seed * 97 + count), count);
                if (seed % 2) devices.reverse();
                let gist = null;
                let lastUpload = 0;
                for (let round = 1; round <= 10; round++) {
                    for (const device of devices) {
                        vi.setSystemTime(START + 48 * HOUR + round * 600_000 + device.clockOff);
                        if (gist) device.rows = registration.foldPull(device.rows, rowsOf(gist), { download: {} });
                        const local = payload(device.rows);
                        const text = gist ? mergeForUpload(local, gist, device.baseline).text : local;
                        if (!gist || addsToRemote(text, gist)) {
                            gist = text;
                            lastUpload = round;
                        }
                        device.baseline = exchangeBaseline(gist, local);
                    }
                }
                expect(lastUpload, `seed ${seed}`).toBeLessThanOrEqual(2);
                for (const device of devices) expect(content(device.rows)).toBe(content(rowsOf(gist)));
            }
        } finally {
            registration.merge = merge;
        }
        // The folds were really asked about copies that differ
        expect(differing).toBeGreaterThan(50);
    });

    test('an upload merge gives the same sessions whichever side is this device', () => {
        for (let seed = 1; seed <= 60; seed++) {
            const [one, other] = devicesOf(random(seed), 2).map((device) => payload(device.rows));
            expect(content(rowsOf(mergeForUpload(one, other, null).text)), `seed ${seed}`).toBe(
                content(rowsOf(mergeForUpload(other, one, null).text))
            );
        }
    });
});
