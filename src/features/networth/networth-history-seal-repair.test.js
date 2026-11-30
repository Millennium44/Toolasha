/**
 * The one-time repair of the step the 3.92.0 seal scroll widening left in growth, through the history's own load:
 * the series, the item maps and the repair flag are read from a storage that holds the real stored shapes.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    const mock = {
        store,
        FOLD_DELETE: Symbol('fold-delete'),
        get: vi.fn(async (key, storeName, fallback) => (store.has(key) ? store.get(key) : fallback)),
        set: vi.fn(async (key, value, storeName, immediate, options) => {
            const fold = options?.fold;
            const next = fold ? (fold(store.get(key), value) ?? value) : value;
            if (next === mock.FOLD_DELETE) store.delete(key);
            else store.set(key, next);
            return true;
        }),
        delete: vi.fn(async (key) => {
            store.delete(key);
            return true;
        }),
        getMany: vi.fn(async (keys) => new Map(keys.map((key) => [key, store.has(key) ? store.get(key) : null]))),
        getAllKeys: vi.fn(async () => [...store.keys()]),
        putAll: vi.fn(async (storeName, entries) => {
            for (const [key, value] of Object.entries(entries)) store.set(key, value);
            return Object.keys(entries).length;
        }),
        isQuotaExceeded: vi.fn(() => false),
    };
    mock.tryGetAllKeys = vi.fn(async () => [...store.keys()]);
    return mock;
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'char-1' } }));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));

const { default: networthHistory } = await import('./networth-history.js');
const { stepsAfter, ruleKey } = await import('./networth-markers.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');

const HOUR = 3_600_000;
const CID = 'char-1';
const LAB = 'networth_includeLabyrinthTokens';
const LAB_RULE = ruleKey(LAB);
const TOKEN = '/items/labyrinth_token';
const WISDOM = '/items/seal_of_wisdom';
const CRIT = '/items/seal_of_critical_rate';
const SERIES_KEY = `networthSeries_${CID}_2026-11`;

// The live jump: 2026-11-24 2:58 PM (-0600)
const T_BEFORE = Date.UTC(2026, 10, 24, 18, 0);
const T_PREV = Date.UTC(2026, 10, 24, 19, 58);
const T_CUR = Date.UTC(2026, 10, 24, 20, 58);
const T_AFTER = Date.UTC(2026, 10, 24, 21, 58);
const BASE = 50_000_000_000;
const WISDOM_VALUE = 123_650_000;
const CRIT_VALUE = 80_890_000;
const SEALS = WISDOM_VALUE + CRIT_VALUE;
// Coins earned between the two readings: real growth that must stay in
const EARNED = 1_000_000;

/** A series point in the stored shape */
const point = (t, total, extra = {}) => ({
    t,
    total,
    nonExcluded: total,
    gold: 1_000_000_000,
    inventory: total - 1_000_000_000,
    equipment: 0,
    listings: 0,
    house: 0,
    abilities: 0,
    guildShrines: 0,
    ...extra,
});

/** A movers record in the stored shape; seal rows are [count, value] */
const record = (t, prevT, total, { wisdom, crit, token = [100, 5_000_000], cut = 0 }) => {
    const row = (hrid, [count, value]) => (value > 0 ? ['h', hrid, 0, count, value] : ['h', hrid, 0, count, 0, 1]);
    return {
        v: 1,
        cid: CID,
        t,
        prevT,
        jump: prevT !== null && Math.abs(total - BASE) >= 100_000_000,
        total,
        nonExcluded: total,
        house: 0,
        abilities: 0,
        shrines: 0,
        pm: 'ask',
        vs: 'officialValue',
        ic: null,
        cut,
        rows: [
            ['h', '/items/philosophers_mirror', 0, 1, 40_000_000_000],
            ...(token ? [row(TOKEN, token)] : []),
            row(WISDOM, wisdom),
            row(CRIT, crit),
        ],
        ex: {},
        exOther: false,
    };
};

/** Put a history, item maps and their index into storage the way the builds before this one left them */
const seed = ({ points, records }) => {
    storageMock.store.set(SERIES_KEY, points);
    for (const rec of records) storageMock.store.set(`networthMovers_${CID}_${rec.t}`, rec);
    storageMock.store.set(
        `networthMoversIndex_${CID}`,
        records.map((rec) => ({ t: rec.t, prevT: rec.prevT, jump: rec.jump, total: rec.total }))
    );
};

const flush = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Load the history as a page open does; no live figure, so no new reading is taken */
const load = async () => {
    networthHistory.disable();
    await networthHistory.initialize({ currentData: null });
    await flush();
};

const theJump = (overrides = {}) => {
    const prevTotal = BASE;
    const curTotal = BASE + SEALS + EARNED;
    return {
        points: [
            point(T_BEFORE, BASE - 2_000_000),
            point(T_PREV, prevTotal),
            point(T_CUR, curTotal),
            point(T_AFTER, curTotal + 500_000),
        ],
        records: [
            record(T_BEFORE, null, BASE - 2_000_000, { wisdom: [4, 0], crit: [2, 0] }),
            record(T_PREV, T_BEFORE, prevTotal, { wisdom: [4, 0], crit: [2, 0], ...overrides.prev }),
            record(T_CUR, T_PREV, curTotal, { wisdom: [4, WISDOM_VALUE], crit: [2, CRIT_VALUE], ...overrides.cur }),
            record(T_AFTER, T_CUR, curTotal + 500_000, { wisdom: [4, WISDOM_VALUE], crit: [2, CRIT_VALUE] }),
        ],
    };
};

const growth = () => networthHistory.getGrowthHistory().map((p) => p.total - BASE);
const repairDone = () => storageMock.store.get(`networthMarkerRepair_${CID}`)?.seals === true;

beforeEach(() => {
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    storageMock.store.clear();
    for (const fn of Object.values(storageMock)) fn.mockClear?.();
});

afterEach(() => {
    networthHistory.disable();
    vi.useRealTimers();
});

describe('the seal scroll step the 3.92.0 widening left unmarked', () => {
    test('seals 0 to valued at the same counts: marked with the exact step, and growth keeps the coins', async () => {
        seed(theJump());
        await load();

        const marked = networthHistory.getHistory().find((p) => p.t === T_CUR);
        expect(marked.marker).toEqual({
            changes: [{ id: LAB_RULE, from: 0, to: 1, step: SEALS, stepCounted: SEALS }],
            step: SEALS,
            stepCounted: SEALS,
            unseparated: [],
            raw: SEALS + EARNED,
        });
        // Every other field of the point is as recorded, and no point was added or lost
        expect({ ...marked, marker: undefined }).toEqual({ ...point(T_CUR, BASE + SEALS + EARNED), marker: undefined });
        expect(networthHistory.getHistory().map((p) => p.t)).toEqual([T_BEFORE, T_PREV, T_CUR, T_AFTER]);
        expect(growth()).toEqual([-2_000_000, 0, EARNED, EARNED + 500_000]);
        expect(stepsAfter(networthHistory.getHistory(), T_BEFORE).step).toBe(SEALS);

        // On disk, with the unmarked copy tombstoned so a peer cannot hand it back
        const stored = storageMock.store.get(SERIES_KEY);
        expect(stored.filter((p) => p.t === T_CUR)).toHaveLength(1);
        expect(stored.find((p) => p.t === T_CUR).marker.step).toBe(SEALS);
        expect(repairDone()).toBe(true);
        const { merge } = mergeForKey('networthHistory', SERIES_KEY);
        const peer = theJump().points;
        const pulled = merge(stored, peer);
        expect(pulled.filter((p) => p.t === T_CUR)).toEqual([stored.find((p) => p.t === T_CUR)]);
    });

    test('a seal count that also changed: only the units held at both readings are the step', async () => {
        // Wisdom 4 -> 6: two scrolls gained between the readings are play
        seed(theJump({ cur: { wisdom: [6, (WISDOM_VALUE * 6) / 4] } }));
        await load();
        const marked = networthHistory.getHistory().find((p) => p.t === T_CUR);
        expect(marked.marker.step).toBe(SEALS);
    });

    test('evidence missing (the reading before the jump has no item map): nothing is marked', async () => {
        const jump = theJump();
        jump.records = jump.records.filter((rec) => rec.t !== T_PREV);
        seed(jump);
        await load();
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
        expect(storageMock.store.get(SERIES_KEY)).toEqual(jump.points);
    });

    test('a token that was not valued before either (switch off, or no price): nothing is marked', async () => {
        seed(theJump({ prev: { token: [100, 0] } }));
        await load();
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
    });

    test('another device read between the two: the step could sit elsewhere, so nothing is marked', async () => {
        const jump = theJump();
        jump.points.splice(2, 0, point(T_PREV + 30 * 60_000, BASE + SEALS));
        seed(jump);
        await load();
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
    });

    test('the switch turned on at that reading is already marked: nothing more', async () => {
        const jump = theJump();
        jump.points[2] = {
            ...jump.points[2],
            marker: {
                changes: [{ id: LAB, from: false, to: true, step: SEALS, stepCounted: SEALS }],
                step: SEALS,
                stepCounted: SEALS,
                unseparated: [],
                raw: SEALS,
            },
        };
        seed(jump);
        await load();
        expect(networthHistory.getHistory()[2].marker.changes.map((c) => c.id)).toEqual([LAB]);
    });

    test('idempotent: a second load, or one with the flag lost, adds nothing', async () => {
        seed(theJump());
        await load();
        const first = storageMock.store.get(SERIES_KEY);
        await load();
        expect(storageMock.store.get(SERIES_KEY)).toEqual(first);
        storageMock.store.delete(`networthMarkerRepair_${CID}`);
        await load();
        expect(networthHistory.getHistory().filter((p) => p.marker)).toHaveLength(1);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(SEALS);
    });

    test('another marker on the same reading keeps its figures and gains the step', async () => {
        const jump = theJump();
        const pricing = {
            changes: [{ id: 'profitCalc_pricingMode', from: 'hybrid', to: 'optimistic' }],
            step: null,
            stepCounted: null,
            unseparated: ['profitCalc_pricingMode'],
            raw: SEALS + EARNED,
            small: true,
        };
        jump.points[2] = { ...jump.points[2], marker: pricing };
        seed(jump);
        await load();
        const marker = networthHistory.getHistory()[2].marker;
        expect(marker.step).toBe(SEALS);
        expect(marker.raw).toBe(SEALS + EARNED);
        expect(marker.unseparated).toEqual(['profitCalc_pricingMode']);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(SEALS);
    });

    test("two devices' repairs, days apart, merged into one series: the step counts once", async () => {
        seed(theJump());
        await load();
        // The other device's first widened reading, three days on, came down in a pull
        const theirs = point(T_CUR + 3 * 24 * HOUR, BASE + SEALS + 9_000_000, {
            marker: {
                changes: [{ id: LAB_RULE, from: 0, to: 1, step: 200_000_000, stepCounted: 200_000_000 }],
                step: 200_000_000,
                stepCounted: 200_000_000,
                unseparated: [],
                raw: 210_000_000,
            },
        });
        networthHistory._adoptPulled(CID, [theirs]);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(SEALS);
        expect(growth().at(-1)).toBe(9_000_000);
    });

    test('a page open with a live figure: the repair lands, then the first reading of December beside it', async () => {
        vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
        seed(theJump());
        const live = {
            totalNetworth: BASE + SEALS + 3_000_000,
            coins: 1_000_000_000,
            excluded: { total: 0, items: [] },
            currentAssets: {
                inventory: { value: BASE + SEALS + 3_000_000 - 1_000_000_000, breakdown: [] },
                equipped: { value: 0, breakdown: [] },
                listings: { value: 0, breakdown: [] },
            },
            fixedAssets: {
                houses: { totalCost: 0, breakdown: [] },
                abilities: { totalCost: 0, breakdown: [] },
                abilityBooks: { totalCost: 0, breakdown: [] },
            },
            valuation: null,
        };
        networthHistory.disable();
        await networthHistory.initialize({ currentData: live });
        await flush();

        const november = storageMock.store.get(SERIES_KEY);
        expect(november.map((p) => p.t)).toEqual([T_BEFORE, T_PREV, T_CUR, T_AFTER]);
        expect(november.filter((p) => p.marker)).toHaveLength(1);
        expect(november[2].marker.step).toBe(SEALS);
        const december = storageMock.store.get(`networthSeries_${CID}_2026-12`);
        expect(december).toHaveLength(1);
        expect(december[0].marker).toBeUndefined();
        expect(storageMock.store.has(`networthSeriesTomb_${CID}`)).toBe(true);
        expect(repairDone()).toBe(true);
        expect(growth().at(-1)).toBe(3_000_000);
    });

    test('an item map index that could not be loaded is not an answer: no flag, tried again', async () => {
        seed(theJump());
        const real = storageMock.get.getMockImplementation();
        storageMock.get.mockImplementation(async (key, store, fallback) => {
            if (key === `networthMoversIndex_${CID}`) throw new Error('aborted');
            return real(key, store, fallback);
        });
        try {
            await load();
        } finally {
            storageMock.get.mockImplementation(real);
        }
        expect(repairDone()).toBe(false);
        await load();
        expect(repairDone()).toBe(true);
        expect(networthHistory.getHistory()[2].marker.step).toBe(SEALS);
    });

    test('maps that could not be read: nothing marked and the repair is tried again next load', async () => {
        seed(theJump());
        const real = storageMock.getMany.getMockImplementation();
        storageMock.getMany.mockImplementation(async (keys) => {
            if (keys.some((key) => key.startsWith('networthMovers_'))) throw new Error('aborted');
            return real(keys);
        });
        try {
            await load();
        } finally {
            storageMock.getMany.mockImplementation(real);
        }
        expect(repairDone()).toBe(false);
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
        await load();
        expect(repairDone()).toBe(true);
        expect(networthHistory.getHistory()[2].marker.step).toBe(SEALS);
    });
});
