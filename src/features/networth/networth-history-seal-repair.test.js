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
    mock.tryGet = vi.fn(async (key, name) => {
        const value = await mock.get(key, name, null);
        return { found: value != null, value };
    });
    return mock;
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'char-1' } }));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));

const { default: networthHistory } = await import('./networth-history.js');
const { stepsAfter, ruleKey, countedShares } = await import('./networth-markers.js');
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
            changes: [{ id: LAB_RULE, from: 0, to: 1, step: SEALS, stepCounted: SEALS, prevT: T_PREV }],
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

    test.each([
        ['the month of history', SERIES_KEY],
        ['the map of the jump', `networthMovers_${CID}_${T_CUR}`],
    ])('%s could not be read: not recorded as nothing to repair, and marked next load', async (_name, damaged) => {
        seed(theJump());
        const real = storageMock.getMany.getMockImplementation();
        // What the storage answers for a key whose read failed
        storageMock.getMany.mockImplementation(async (keys) => {
            const read = await real(keys);
            if (read.has(damaged)) read.set(damaged, null);
            return read;
        });
        try {
            await load();
        } finally {
            storageMock.getMany.mockImplementation(real);
        }
        expect(repairDone()).toBe(false);
        await load();
        expect(repairDone()).toBe(true);
        expect(networthHistory.getHistory().find((p) => p.t === T_CUR).marker.step).toBe(SEALS);
    });

    test('a stored state that never reads does not hold back a jump the maps show', async () => {
        seed(theJump());
        const real = storageMock.tryGet.getMockImplementation();
        storageMock.tryGet.mockImplementation(async (key, name) =>
            key === `networthMarkerState_${CID}` ? null : real(key, name)
        );
        try {
            await load();
        } finally {
            storageMock.tryGet.mockImplementation(real);
        }
        expect(networthHistory.getHistory().find((p) => p.t === T_CUR).marker.step).toBe(SEALS);
        expect(repairDone()).toBe(true);
    });

    // Another device widened first; this one's old-build readings came after it, then its own upgrade (the jump)
    test.each([1, 3])('%i widened readings of another device before the old ones: not marked', async (count) => {
        const jump = theJump();
        const other = Array.from({ length: count }, (_, i) =>
            point(T_BEFORE - (count - i) * HOUR, BASE - 2_000_000 + SEALS)
        );
        seed({ ...jump, points: [...other, ...jump.points] });
        await load();
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
        expect(repairDone()).toBe(true);
        // The drop to the old readings stays cancelled by the rise: no lasting loss
        const g = networthHistory.getGrowthHistory();
        expect(g.find((p) => p.t === T_CUR).total - g[0].total).toBe(EARNED + 2_000_000);
    });

    test('own readings whose maps retention dropped, small dips included, still get the jump marked', async () => {
        const jump = theJump();
        const own = [5, 4, 3, 2, 1].map((h) => point(T_BEFORE - h * HOUR, BASE - 2_000_000 - (h % 2) * 5_000_000));
        seed({ ...jump, points: [...own, ...jump.points] });
        await load();
        expect(networthHistory.getHistory().find((p) => p.t === T_CUR).marker.step).toBe(SEALS);
    });

    test('a map that is gone for good does not hold back a jump the others show', async () => {
        seed(theJump());
        storageMock.store.delete(`networthMovers_${CID}_${T_BEFORE}`);
        await load();
        expect(networthHistory.getHistory().find((p) => p.t === T_CUR).marker.step).toBe(SEALS);
        expect(repairDone()).toBe(true);
    });
});

describe('no labyrinth token held, so nothing proves the old rule', () => {
    test('a price-outage recovery inside the window (seals 0 then valued, a week after release) is not marked', async () => {
        const OUT = Date.UTC(2026, 10, 30, 12, 0);
        const BACK = OUT + HOUR;
        seed({
            points: [point(OUT, BASE), point(BACK, BASE + SEALS)],
            records: [
                record(OUT, null, BASE, { wisdom: [4, 0], crit: [2, 0], token: null }),
                record(BACK, OUT, BASE + SEALS, { wisdom: [4, WISDOM_VALUE], crit: [2, CRIT_VALUE], token: null }),
            ],
        });
        await load();
        expect(networthHistory.getHistory()).toHaveLength(2);
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
    });

    test('the real 11-24 jump without a token held is left unmarked too (the mild side)', async () => {
        const jump = theJump({ prev: { token: null }, cur: { token: null } });
        seed(jump);
        await load();
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
    });
});

describe('after retention dropped the real pair', () => {
    test('a later price-outage recovery (seals held, valued 0, then valued, no token) is not taken for it', async () => {
        const OUT = Date.UTC(2026, 11, 10, 12, 0);
        const BACK = OUT + HOUR;
        vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
        seed({
            points: [point(OUT, BASE), point(BACK, BASE + SEALS)],
            records: [
                record(OUT, null, BASE, { wisdom: [4, 0], crit: [2, 0], token: null }),
                record(BACK, OUT, BASE + SEALS, { wisdom: [4, WISDOM_VALUE], crit: [2, CRIT_VALUE], token: null }),
            ],
        });
        storageMock.store.delete(SERIES_KEY);
        storageMock.store.set(`networthSeries_${CID}_2026-12`, [point(OUT, BASE), point(BACK, BASE + SEALS)]);
        await load();
        expect(networthHistory.getHistory()).toHaveLength(2);
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
    });
});

describe('a device that skipped 3.92 to 3.95 and read before its first pull', () => {
    // Device 2's last reading was under a build without the seals; its stored state says so
    const D2_OLD = Date.UTC(2026, 10, 19, 12, 0);
    const D2_NOW = Date.UTC(2026, 11, 1, 12, 0);

    const liveWithSeals = () => {
        const inventory = [
            { itemHrid: TOKEN, enhancementLevel: 0, count: 100, value: 5_000_000 },
            { itemHrid: WISDOM, enhancementLevel: 0, count: 4, value: WISDOM_VALUE },
            { itemHrid: CRIT, enhancementLevel: 0, count: 2, value: CRIT_VALUE },
        ];
        const items = inventory.reduce((sum, item) => sum + item.value, 0);
        return {
            totalNetworth: BASE + SEALS + 7_000_000,
            coins: 1_000_000_000,
            excluded: { total: 0, items: [] },
            currentAssets: {
                inventory: { value: items, breakdown: inventory },
                equipped: { value: 0, breakdown: [] },
                listings: { value: 0, breakdown: [] },
            },
            fixedAssets: {
                houses: { totalCost: 0, breakdown: [] },
                abilities: { totalCost: 0, breakdown: [] },
                abilityBooks: { totalCost: 0, breakdown: [] },
            },
            valuation: { [LAB]: true, [LAB_RULE]: 1 },
        };
    };

    test('its own marker counts, through a pull, until the repair from device 1 lands; then only 11-24 counts, once', async () => {
        vi.setSystemTime(new Date(D2_NOW));
        seed({
            points: [point(D2_OLD, BASE - 5_000_000)],
            records: [record(D2_OLD, null, BASE - 5_000_000, { wisdom: [4, 0], crit: [2, 0] })],
        });
        storageMock.store.set(`networthMarkerState_${CID}`, { t: D2_OLD, settings: { [LAB]: true } });
        networthHistory.disable();
        await networthHistory.initialize({ currentData: liveWithSeals() });
        await flush();

        const mine = networthHistory.getHistory().at(-1);
        expect(mine.marker.changes).toEqual([
            { id: LAB_RULE, from: 0, to: 1, step: SEALS, stepCounted: SEALS, prevT: D2_OLD },
        ]);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(SEALS);

        // The pull brings device 1's readings, its 11-24 jump not yet marked. Points between device 2's two readings
        // alone do not say where the step was, so device 2's marker keeps counting, once
        const d1 = theJump().points;
        networthHistory._adoptPulled(CID, d1);
        expect([...countedShares(networthHistory.getHistory()).keys()]).toEqual([D2_NOW]);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(SEALS);

        // Device 1 upgrades and repairs; its marked copy replaces the unmarked one: the step counts once, there
        const repaired = {
            ...d1[2],
            marker: {
                changes: [{ id: LAB_RULE, from: 0, to: 1, step: SEALS, stepCounted: SEALS, prevT: T_PREV }],
                step: SEALS,
                stepCounted: SEALS,
                unseparated: [],
                raw: SEALS + EARNED,
            },
        };
        networthHistory._adoptPulled(CID, [repaired], [d1[2]]);
        expect([...countedShares(networthHistory.getHistory()).keys()]).toEqual([T_CUR]);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(SEALS);
    });

    test("device 1 holding device 2's misplaced marker still repairs its own jump, and it counts once", async () => {
        const jump = theJump();
        const d2Marked = point(D2_NOW, BASE + SEALS + 7_000_000, {
            marker: {
                changes: [{ id: LAB_RULE, from: 0, to: 1, step: SEALS, stepCounted: SEALS, prevT: D2_OLD }],
                step: SEALS,
                stepCounted: SEALS,
                unseparated: [],
                raw: SEALS + 12_000_000,
            },
        });
        jump.points = [point(D2_OLD, BASE - 5_000_000), ...jump.points];
        seed(jump);
        storageMock.store.set(`networthSeries_${CID}_2026-12`, [d2Marked]);
        await load();
        const history = networthHistory.getHistory();
        expect(history.find((p) => p.t === T_CUR).marker.step).toBe(SEALS);
        expect([...countedShares(history).keys()]).toEqual([T_CUR]);
        expect(stepsAfter(history, 0).step).toBe(SEALS);
    });
});

describe('a device that upgrades straight from a pre-3.92 build after the release (#1162)', () => {
    // Its last readings came after the release date but under a build without the seals
    const T_OLD1 = Date.UTC(2026, 10, 28, 12, 0);
    const T_OLD2 = T_OLD1 + HOUR;
    const NOW_IN_WINDOW = Date.UTC(2026, 11, 2, 12, 0);
    const NOW_AFTER_WINDOW = Date.UTC(2026, 11, 10, 12, 0);
    const COINS = 7_000_000;

    const live = () => {
        const inventory = [
            { itemHrid: TOKEN, enhancementLevel: 0, count: 100, value: 5_000_000 },
            { itemHrid: WISDOM, enhancementLevel: 0, count: 4, value: WISDOM_VALUE },
            { itemHrid: CRIT, enhancementLevel: 0, count: 2, value: CRIT_VALUE },
        ];
        const items = inventory.reduce((sum, item) => sum + item.value, 0);
        return {
            totalNetworth: BASE + SEALS + COINS,
            coins: 1_000_000_000,
            excluded: { total: 0, items: [] },
            currentAssets: {
                inventory: { value: items, breakdown: inventory },
                equipped: { value: 0, breakdown: [] },
                listings: { value: 0, breakdown: [] },
            },
            fixedAssets: {
                houses: { totalCost: 0, breakdown: [] },
                abilities: { totalCost: 0, breakdown: [] },
                abilityBooks: { totalCost: 0, breakdown: [] },
            },
            valuation: { [LAB]: true, [LAB_RULE]: 1 },
        };
    };

    /** The old build's readings: seals held at 0 beside a valued token, and its unversioned state */
    const seedOldBuild = ({ stateT = T_OLD2, versioned = false, seals = true } = {}) => {
        const sealRows = seals ? { wisdom: [4, 0], crit: [2, 0] } : { wisdom: [0, 0], crit: [0, 0] };
        seed({
            points: [point(T_OLD1, BASE - 2_000_000), point(T_OLD2, BASE)],
            records: [record(T_OLD1, null, BASE - 2_000_000, sealRows), record(T_OLD2, T_OLD1, BASE, sealRows)],
        });
        const settings = versioned ? { [LAB]: true, [LAB_RULE]: 1 } : { [LAB]: true };
        storageMock.store.set(`networthMarkerState_${CID}`, { t: stateT, settings });
    };

    const open = async (currentData) => {
        networthHistory.disable();
        await networthHistory.initialize({ currentData });
        await flush();
    };

    const expectWidenedReadingMarked = () => {
        const history = networthHistory.getHistory();
        const mine = history.at(-1);
        expect(mine.marker.changes).toEqual([
            { id: LAB_RULE, from: 0, to: 1, step: SEALS, stepCounted: SEALS, prevT: T_OLD2 },
        ]);
        expect(mine.marker.step).toBe(SEALS);
        expect(mine.marker.raw).toBe(SEALS + COINS);
        // Every point kept, one marker, the coins earned stay growth
        expect(history.map((p) => p.t).slice(0, 2)).toEqual([T_OLD1, T_OLD2]);
        expect(history.filter((p) => p.marker)).toHaveLength(1);
        expect(stepsAfter(history, 0).step).toBe(SEALS);
        expect(growth().at(-1)).toBe(COINS);
        expect(repairDone()).toBe(true);
    };

    test('inside the window: the first upgraded reading is marked, not recorded as nothing to do', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild();
        await open(live());
        expectWidenedReadingMarked();
        const stored = storageMock.store.get(`networthSeries_${CID}_2026-12`);
        expect(stored).toHaveLength(1);
        expect(stored[0].marker.step).toBe(SEALS);
    });

    test('after the window has closed: its own first reading under the widening is still marked', async () => {
        vi.setSystemTime(new Date(NOW_AFTER_WINDOW));
        seedOldBuild();
        await open(live());
        expectWidenedReadingMarked();
    });

    test('repeated startups with no reading: nothing written, still waiting; the reading then marks it once', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild();
        const series = structuredClone(storageMock.store.get(SERIES_KEY));
        await open(null);
        await open(null);
        expect(repairDone()).toBe(false);
        expect(storageMock.store.get(SERIES_KEY)).toEqual(series);
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);

        await open(live());
        expectWidenedReadingMarked();
        // Later loads add nothing
        vi.setSystemTime(new Date(NOW_IN_WINDOW + 2 * HOUR));
        await open(null);
        await open(live());
        expect(networthHistory.getHistory().filter((p) => p.marker)).toHaveLength(1);
        expect(stepsAfter(networthHistory.getHistory(), 0).step).toBe(SEALS);
        expect(growth().at(-1)).toBe(COINS);
    });

    test('a stored state that could not be read is not an answer: nothing recorded, and marked next load', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild();
        const [get, tryGet] = [storageMock.get.getMockImplementation(), storageMock.tryGet.getMockImplementation()];
        const damaged = `networthMarkerState_${CID}`;
        storageMock.get.mockImplementation(async (key, ...rest) => (key === damaged ? rest[1] : get(key, ...rest)));
        storageMock.tryGet.mockImplementation(async (key, name) => (key === damaged ? null : tryGet(key, name)));
        try {
            await open(null);
        } finally {
            storageMock.get.mockImplementation(get);
            storageMock.tryGet.mockImplementation(tryGet);
        }
        expect(repairDone()).toBe(false);
        await open(live());
        expectWidenedReadingMarked();
    });

    test('an older state stored before the release: the reading marks itself and the repair adds nothing', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild({ stateT: Date.UTC(2026, 10, 20, 12, 0) });
        await open(live());
        expectWidenedReadingMarked();
    });

    test('a state already versioned (a widening build read last): seals at 0 there are not waited on', async () => {
        // Under the widened rule only a pricing gap leaves seals at 0, and their return is not the widening
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild({ versioned: true });
        await open(live());
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
        expect(growth().at(-1)).toBe(SEALS + COINS);
        expect(repairDone()).toBe(true);
    });

    test('no seals held under the old build: nothing to wait for, recorded done at once', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild({ seals: false });
        await open(null);
        expect(repairDone()).toBe(true);
    });

    test('the upgraded reading still has no valued seal: recorded done, nothing marked', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild();
        const unpriced = live();
        unpriced.currentAssets.inventory.breakdown = unpriced.currentAssets.inventory.breakdown.map((item) =>
            item.itemHrid === TOKEN ? item : { ...item, value: 0 }
        );
        unpriced.totalNetworth = BASE + COINS;
        await open(unpriced);
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
        expect(growth().at(-1)).toBe(COINS);
        expect(repairDone()).toBe(true);
    });

    test("another device's reading between the two: the step could sit there, so nothing is marked", async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild();
        storageMock.store.set(SERIES_KEY, [
            ...storageMock.store.get(SERIES_KEY),
            point(Date.UTC(2026, 10, 30, 12, 0), BASE + SEALS + 3_000_000),
        ]);
        await open(live());
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
        expect(repairDone()).toBe(true);
    });

    test('its own map not on disk yet when the repair reruns: the one in memory is used', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        seedOldBuild();
        const real = storageMock.getMany.getMockImplementation();
        const ownKey = `networthMovers_${CID}_${NOW_IN_WINDOW}`;
        storageMock.getMany.mockImplementation(async (keys) => {
            const read = await real(keys);
            if (read.has(ownKey)) read.set(ownKey, null);
            return read;
        });
        try {
            await open(live());
        } finally {
            storageMock.getMany.mockImplementation(real);
        }
        expectWidenedReadingMarked();
    });

    describe('another device widened first, before these old-build readings', () => {
        // The other device's 11-24 jump sits before this device's 11-28 readings, which are valued SEALS lower
        const otherDevice = (marked) => [
            point(T_PREV, BASE),
            point(T_CUR, BASE + SEALS, {
                ...(marked && {
                    marker: {
                        changes: [{ id: LAB_RULE, from: 0, to: 1, step: SEALS, stepCounted: SEALS, prevT: T_PREV }],
                        step: SEALS,
                        stepCounted: SEALS,
                        unseparated: [],
                        raw: SEALS,
                    },
                }),
            }),
        ];
        const seedBoth = (marked) => {
            vi.setSystemTime(new Date(NOW_IN_WINDOW));
            seedOldBuild();
            storageMock.store.set(SERIES_KEY, [...otherDevice(marked), ...storageMock.store.get(SERIES_KEY)]);
        };

        test('its marked jump is already in the series: the step counts once, and growth is the coins', async () => {
            seedBoth(true);
            await open(live());
            const history = networthHistory.getHistory();
            expect([...countedShares(history).keys()]).toEqual([T_CUR]);
            expect(stepsAfter(history, 0).step).toBe(SEALS);
            // From the other device's last reading before its jump: no lasting loss, no double count
            const g = networthHistory.getGrowthHistory();
            const from = g.find((p) => p.t === T_PREV).total;
            expect(g.at(-1).total - from).toBe(COINS);
        });

        test('its jump unmarked: nothing is marked here, so the old readings drop is still cancelled', async () => {
            seedBoth(false);
            await open(live());
            const history = networthHistory.getHistory();
            expect(history.some((p) => p.marker)).toBe(false);
            expect(repairDone()).toBe(true);
            // Over this device's own stretch (from the other device's widened reading to now): the coins, no lasting
            // loss. The other device's unmarked jump stays growth, the mild side, as before
            const g = networthHistory.getGrowthHistory();
            expect(g.at(-1).total - g.find((p) => p.t === T_CUR).total).toBe(COINS);
            expect(g.at(-1).total - g.find((p) => p.t === T_PREV).total).toBe(SEALS + COINS);
        });

        test('several widened readings there, then old ones here: no false loss after the window', async () => {
            vi.setSystemTime(new Date(NOW_AFTER_WINDOW));
            seedOldBuild();
            const widened = [0, 1, 2].map((i) => point(Date.UTC(2026, 10, 25, 10 + i, 0), BASE + SEALS));
            storageMock.store.set(SERIES_KEY, [point(T_PREV, BASE), ...widened, ...storageMock.store.get(SERIES_KEY)]);
            await open(live());
            expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
            const g = networthHistory.getGrowthHistory();
            expect(g.at(-1).total - g.find((p) => p.t === widened[2].t).total).toBe(COINS);
        });

        test('its jump unmarked, its marked copy pulled later: the step counts once, there', async () => {
            seedBoth(false);
            await open(live());
            const [, unmarked] = otherDevice(false);
            const [, marked] = otherDevice(true);
            networthHistory._adoptPulled(CID, [marked], [unmarked]);
            const history = networthHistory.getHistory();
            expect([...countedShares(history).keys()]).toEqual([T_CUR]);
            expect(stepsAfter(history, 0).step).toBe(SEALS);
            const g = networthHistory.getGrowthHistory();
            expect(g.at(-1).total - g.find((p) => p.t === T_PREV).total).toBe(COINS);
        });
    });

    test('a fresh install (no maps, no state): nothing waits and nothing is marked', async () => {
        vi.setSystemTime(new Date(NOW_IN_WINDOW));
        await open(live());
        expect(networthHistory.getHistory()).toHaveLength(1);
        expect(networthHistory.getHistory()[0].marker).toBeUndefined();
        vi.setSystemTime(new Date(NOW_IN_WINDOW + HOUR));
        await open(live());
        expect(networthHistory.getHistory().some((p) => p.marker)).toBe(false);
        expect(repairDone()).toBe(true);
    });
});
