/**
 * Purdora's Box and seal revaluation through the real net worth feature: the real calculator, chest calculator and
 * history, driven by a login, a price tick and a settings flip.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import gameData from '../market/__fixtures__/purdoras-box.json';

const state = vi.hoisted(() => ({
    settings: {},
    settingListeners: new Map(),
    prices: {},
    priceListeners: new Set(),
    events: new Map(),
    store: new Map(),
    characterId: 'char-1',
    items: [],
    excluded: new Set(),
    estimated: new Set(),
    /** Held while the chest workers are busy, so the calculator stays unready */
    workers: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key],
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        onSettingChange: (key, callback) => {
            if (!state.settingListeners.has(key)) state.settingListeners.set(key, new Set());
            state.settingListeners.get(key).add(callback);
            return () => state.settingListeners.get(key).delete(callback);
        },
        isFeatureEnabled: () => false,
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => gameData,
        getCombinedData: () => ({
            characterItems: state.items,
            itemDetailMap: gameData.itemDetailMap,
            myMarketListings: [],
        }),
        getItemDetails: (hrid) => gameData.itemDetailMap[hrid] ?? null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 100 }],
        getCurrentCharacterId: () => state.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getMarketItemValues: () => null,
        on: (event, handler) => {
            if (!state.events.has(event)) state.events.set(event, new Set());
            state.events.get(event).add(handler);
        },
        off: (event, handler) => state.events.get(event)?.delete(handler),
        emit: () => {},
    },
}));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true, on: () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => structuredClone(state.store.get(key) ?? fallback),
        tryGet: async (key) => ({ found: state.store.has(key), value: structuredClone(state.store.get(key) ?? null) }),
        getMany: async (keys) => new Map(keys.map((key) => [key, structuredClone(state.store.get(key) ?? null)])),
        getAllKeys: async () => [...state.store.keys()],
        tryGetAllKeys: async () => [...state.store.keys()],
        set: async (key, value) => {
            state.store.set(key, structuredClone(value));
            return true;
        },
        putAll: async (store, entries) => {
            for (const [key, value] of Object.entries(entries)) state.store.set(key, structuredClone(value));
            return Object.keys(entries).length;
        },
        delete: async (key) => state.store.delete(key),
        update: async (key, store, change) => {
            const next = change(structuredClone(state.store.get(key) ?? null));
            if (next !== undefined) state.store.set(key, structuredClone(next));
            return true;
        },
        isQuotaExceeded: () => false,
        onBeforeTeardown: () => () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => true,
        fetch: async () => ({}),
        marketData: {},
        getPrice: () => null,
        getPricesBatch: () => new Map(),
        on: (handler) => state.priceListeners.add(handler),
        off: (handler) => state.priceListeners.delete(handler),
    },
}));
vi.mock('../../utils/market-data.js', () => {
    const price = (hrid) => state.prices[hrid] ?? null;
    return {
        onProfitPriceInputsChange: () => {},
        getPricingMode: () => 'ask',
        isPriceEstimated: () => false,
        getItemPrice: (hrid) => price(hrid),
        getItemPriceInfo: (hrid) => ({ price: price(hrid), source: null, estimated: state.estimated.has(hrid) }),
        getItemPrices: (hrid) => (price(hrid) === null ? null : { ask: price(hrid), bid: price(hrid) }),
        getModeBookSellPrice: (hrid) => price(hrid),
    };
});
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../../utils/ev-worker-manager.js', () => ({
    calculateEVBatch: async () => {
        await state.workers;
        throw new Error('no workers here');
    },
    terminateEVWorkerPool: () => {},
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('./networth-exclusions.js', () => ({
    initExclusions: async () => {},
    exclusionsStatus: () => 'loaded',
    isExcluded: (type, value) => state.excluded.has(`${type}:${value}`),
    getExclusions: () => [...state.excluded].map((e) => ({ type: e.split(':')[0], value: e.split(':')[1] })),
}));

const { default: feature } = await import('./index.js');
const { default: history, seriesStore } = await import('./networth-history.js');
const { default: movers } = await import('./networth-movers.js');
const { default: calculator } = await import('../market/expected-value-calculator.js');
const { stepsAfter, ruleKey, describeChanges } = await import('./networth-markers.js');

const HOUR = 3_600_000;
const LAB = 'networth_includeLabyrinthTokens';
const LAB_RULE = ruleKey(LAB);
const RESPECT = 'expectedValue_respectPricingMode';
const COMBAT = '/items/purdoras_box_combat';
const SKILLING = '/items/purdoras_box_skilling';
const SEAL = '/items/seal_of_damage';

const settle = () => vi.advanceTimersByTimeAsync(2_000);

/** A login: what the feature does, the history's initialize, with the first calculation made before the chests are */
const login = async ({ ready = true } = {}) => {
    seriesStore.forget();
    movers.reset();
    history.history = [];
    history.markerState = null;
    if (ready) await calculator.initialize();
    await feature.recalculate();
    await history.initialize(feature);
    await settle();
};

const logout = async () => {
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    history.disable();
    calculator.cleanup();
};

/** The hourly snapshot, on the timer `initialize` registered */
const nextHour = async () => {
    await vi.advanceTimersByTimeAsync(HOUR);
    await settle();
};

const flip = async (key, value) => {
    state.settings[key] = value;
    state.settingListeners.get(key)?.forEach((callback) => callback(value));
    await settle();
    await calculator.initialize();
    await feature.recalculate();
};

const tick = (hrid, price) => {
    state.prices[hrid] = price;
    state.priceListeners.forEach((handler) => handler({ full: false, keys: new Set([hrid]) }));
};

const points = () => history.getHistory();
const boxRows = (record) => record.rows.filter((row) => row[1].startsWith('/items/purdoras_box_'));
const boxValue = (record) => boxRows(record).reduce((sum, row) => sum + row[4], 0);

/**
 * Rewrite what this session stored as the build before would have left it: boxes without capes, compass and seals,
 * seals at 30 tokens, rule version 1 and no pricing-respect key.
 */
const asOlderBuild = ({ boxes = 0.5, seals = 10, units = false } = {}) => {
    const id = state.characterId;
    if (!points().length) throw new Error('no reading to rewrite');
    const stateKey = `networthMarkerState_${id}`;
    const stored = state.store.get(stateKey);
    stored.settings[LAB_RULE] = 1;
    delete stored.settings[RESPECT];
    const last = points().at(-1);
    const record = state.store.get(`networthMovers_${id}_${last.t}`) ?? movers.last;
    let change = 0;
    for (const row of record.rows) {
        const factor = row[1].startsWith('/items/purdoras_box_') ? boxes : row[1] === SEAL ? seals : 1;
        change += row[4] * factor - row[4];
        row[4] *= factor;
    }
    for (const [hrid, amount] of Object.entries(record.ex || {})) {
        const factor = hrid.startsWith('/items/purdoras_box_') ? boxes : hrid === SEAL ? seals : 1;
        change += amount * factor - amount;
        record.ex[hrid] = amount * factor;
    }
    // Units of excluded items came with rule version 2
    if (!units) delete record.exN;
    record.total += change;
    state.store.set(`networthMovers_${id}_${last.t}`, record);
    for (const [key, value] of state.store) {
        if (!key.startsWith(`networthSeries_${id}`)) continue;
        for (const point of value) if (point.t === last.t) point.total += change;
    }
    return change;
};

const held = (hrid, count) => ({
    itemHrid: hrid,
    count,
    enhancementLevel: 0,
    itemLocationHrid: '/item_locations/inventory',
});

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
    state.settings = {
        [LAB]: true,
        [RESPECT]: true,
        networth_pricingMode: 'ask',
        profitCalc_pricingMode: 'hybrid',
        untradableCapeBaseValue: 'zero',
    };
    state.prices = {
        '/items/labyrinth_essence': 618,
        '/items/labyrinth_refinement_shard': 3_150_000,
        '/items/pathbreaker_lodestone': 5_000_000,
    };
    state.store = new Map();
    state.characterId = 'char-1';
    state.excluded = new Set();
    feature.currentData = null;
    state.estimated = new Set();
    state.workers = null;
    state.items = [held(COMBAT, 100), held(SKILLING, 100), held(SEAL, 10), held('/items/coin', 1_000_000)];
});

afterEach(async () => {
    await logout();
    vi.useRealTimers();
});

describe.each([true, false])('the update, labyrinth switch %s', (on) => {
    beforeEach(() => {
        state.settings[LAB] = on;
    });

    test('a login before the chests are priced waits, then marks exactly the revaluation', async () => {
        await login();
        const now = boxValue(movers.last);
        await settle();
        const change = asOlderBuild({ seals: on ? 10 : 1 });
        await logout();

        await login({ ready: false });

        const point = points().at(-1);
        expect(points()).toHaveLength(2);
        expect(boxValue(movers.last)).toBeCloseTo(now, -1);
        expect(point.marker.changes.map((c) => c.id)).toEqual([LAB_RULE]);
        expect(point.marker.step).toBeCloseTo(-change, -1);
        expect(describeChanges(point.marker)).toContain("Purdora's Boxes");
        // What is left in growth is nothing: no market moved
        expect(point.total - points()[0].total - stepsAfter(points(), 0).step).toBeCloseTo(0, -1);
        await nextHour();
        expect(points().at(-1).marker).toBeUndefined();
    });

    test('a price tick reopening the gap at the hourly reading records no empty boxes', async () => {
        await login();
        const first = boxValue(movers.last);
        await vi.advanceTimersByTimeAsync(HOUR - 5_000);

        // The tick drops the chest table and its rebuild is still running when the figure is recalculated
        let release;
        state.workers = new Promise((resolve) => (release = resolve));
        tick('/items/labyrinth_essence', 619);
        await vi.advanceTimersByTimeAsync(1_000);
        await feature.recalculate();
        expect(feature.currentData.containersPending).toBe(true);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(points()).toHaveLength(1);

        state.workers = null;
        release();
        await settle();
        expect(points()).toHaveLength(2);
        expect(boxValue(movers.last)).toBeGreaterThanOrEqual(first);
    });
});

describe('the calculator not ready', () => {
    test('a reading made then says so, and is not recorded', async () => {
        await calculator.initialize();
        calculator.isInitialized = false;
        await feature.recalculate();
        expect(feature.currentData.containersPending).toBe(true);
    });

    test('a character holding no chest does not wait', async () => {
        state.items = [held(SEAL, 1)];
        await feature.recalculate();
        expect(feature.currentData.containersPending).toBe(false);
    });
});

describe('flipping the switch', () => {
    test.each([
        [true, false],
        [false, true],
    ])('from %s to %s puts the change inside held boxes in the step', async (from, to) => {
        state.settings[LAB] = from;
        await login();
        const before = points().at(-1).total;

        await flip(LAB, to);
        await nextHour();

        const point = points().at(-1);
        expect(point.marker.changes.map((c) => c.id)).toEqual([LAB]);
        expect(point.marker.step).toBeCloseTo(point.total - before, -1);
    });

    test.each([
        [true, false],
        [false, true],
    ])('from %s to %s with everything priced is an exact step, never "at least"', async (from, to) => {
        // Every line of the shop and both boxes priced: only the switch leaves the boxes partial
        state.items = [held(COMBAT, 100), held(SEAL, 10)];
        state.settings[LAB] = from;
        await login();
        await flip(LAB, to);
        await nextHour();
        const boxFlag = movers.last.rows.find((row) => row[1] === COMBAT)[5] || 0;
        expect(boxFlag !== 0).toBe(!to);
        expect(points().at(-1).marker.floor).toBeUndefined();
    });

    test('with no box held, the step is the seals alone', async () => {
        state.items = [held(SEAL, 10)];
        await login();
        const before = points().at(-1).total;
        await flip(LAB, false);
        await nextHour();
        expect(points().at(-1).marker.step).toBeCloseTo(points().at(-1).total - before, -1);
    });

    test('a box sold in the same span is not part of the step', async () => {
        await login();
        const row = (hrid) => movers.last.rows.find((r) => r[1] === hrid)[4];
        const before = { seal: row(SEAL), box: row(SKILLING) };
        await flip(LAB, false);
        state.items = state.items.filter((item) => item.itemHrid !== COMBAT);
        await feature.recalculate();
        await nextHour();
        const step = row(SEAL) - before.seal + (row(SKILLING) - before.box);
        expect(points().at(-1).marker.step).toBeCloseTo(step, -1);
    });

    test('a box that has really become worthless stays out of the step', async () => {
        await login();
        const seal = movers.last.rows.find((r) => r[1] === SEAL)[4];
        // Nothing prices anything a box holds
        state.prices = {};
        tick('/items/labyrinth_essence', undefined);
        await settle();
        await flip(LAB, false);
        await nextHour();
        expect(boxValue(movers.last)).toBe(0);
        expect(points().at(-1).marker.step).toBeCloseTo(-seal, -1);
    });
});

describe('excluded items and boxes', () => {
    test.each([
        ['box', `item:${COMBAT}`],
        ['seal', `item:${SEAL}`],
    ])('an excluded %s puts its revaluation in the total step and not the counted one', async (_name, key) => {
        state.excluded = new Set([key]);
        await login();
        await settle();
        const change = asOlderBuild({ units: true });
        await logout();

        await login();

        const marker = points().at(-1).marker;
        expect(marker.step).toBeCloseTo(-change, -1);
        expect(marker.step).not.toBe(marker.stepCounted);
        expect(marker.floor).toContain(LAB_RULE);
    });

    test('the reading an older build left has no units: the excluded box is left out and the step is a floor', async () => {
        state.excluded = new Set([`item:${COMBAT}`]);
        await login();
        await settle();
        asOlderBuild();
        await logout();

        await login();

        const marker = points().at(-1).marker;
        expect(marker.step).toBe(marker.stepCounted);
        expect(marker.floor).toContain(LAB_RULE);
    });

    test('switch off with only an excluded box held is still marked', async () => {
        state.settings[LAB] = false;
        state.items = [held(SKILLING, 100)];
        state.excluded = new Set([`item:${SKILLING}`]);
        await login();
        await settle();
        const change = asOlderBuild({ units: true });
        await logout();
        await login();
        expect(points().at(-1).marker.step).toBeCloseTo(-change, -1);
    });

    test('switch off with no box held marks nothing', async () => {
        state.settings[LAB] = false;
        state.items = [held(SEAL, 10)];
        await login();
        await settle();
        asOlderBuild({ seals: 1 });
        await logout();
        await login();
        expect(points().at(-1).marker).toBeUndefined();
    });
});

describe('the pricing-respect setting', () => {
    test('a state stored without it is quiet, and flipping it afterwards is marked', async () => {
        await login();
        await logout();
        delete state.store.get('networthMarkerState_char-1').settings[RESPECT];
        await login();
        expect(points().at(-1).marker).toBeUndefined();

        await flip(RESPECT, false);
        await nextHour();
        expect(points().at(-1).marker.changes).toEqual([{ id: RESPECT, from: true, to: false }]);
    });
});

describe('a reading before that had the boxes at 0 (the older build had no wait)', () => {
    test.each([true, false])('switch %s: the box is left out of the step, which is marked a floor', async (on) => {
        state.settings[LAB] = on;
        await login();
        await settle();
        asOlderBuild({ boxes: 0, seals: on ? 10 : 1 });
        await logout();

        await login();

        const marker = points().at(-1).marker;
        expect(marker.step).toBeLessThanOrEqual(0);
        expect(marker.floor).toContain(LAB_RULE);
    });
});

describe('a held seal resting on an estimated price', () => {
    test('says so on its row in the token breakdown', async () => {
        const shopLines = ['labyrinth_essence', 'labyrinth_refinement_shard', 'pathbreaker_lodestone'];
        state.estimated = new Set(shopLines.map((name) => `/items/${name}`));
        await calculator.initialize();
        await feature.recalculate();
        const seal = feature.currentData.tokens.items.find((item) => item.itemHrid === SEAL);
        expect(seal.note).toContain('from an estimated price');
    });
});

describe('a calculator that does not answer', () => {
    const DUNGEON_CHEST = '/items/chimerical_chest';
    /** Every rebuild throws outside the worker's own try, or never returns */
    const broken = {
        throws: () =>
            vi.spyOn(calculator, 'buildPriceMap').mockImplementation(() => {
                throw new Error('bad drop table');
            }),
        hangs: () => {
            state.workers = new Promise(() => {});
            return null;
        },
    };

    afterEach(() => vi.restoreAllMocks());

    test.each(['throws', 'hangs'])('one that %s: recorded by the third hour, and again later', async (how) => {
        broken[how]();
        await login({ ready: false });
        expect(points()).toHaveLength(0);
        await nextHour();
        await nextHour();
        expect(points()).toHaveLength(0);
        await nextHour();
        expect(points()).toHaveLength(1);
        await nextHour();
        await nextHour();
        await nextHour();
        expect(points()).toHaveLength(2);
    });

    test('dungeon chests only are not waited on for ever either', async () => {
        gameData.openableLootDropMap[DUNGEON_CHEST] = [
            { itemHrid: '/items/coin', dropRate: 1, minCount: 1000, maxCount: 1000 },
        ];
        gameData.itemDetailMap[DUNGEON_CHEST] = { name: 'Chimerical Chest', isOpenable: true };
        try {
            state.items = [held(DUNGEON_CHEST, 5), held('/items/coin', 1_000)];
            broken.throws();
            await login({ ready: false });
            for (let hour = 0; hour < 3; hour += 1) await nextHour();
            expect(points()).toHaveLength(1);
        } finally {
            delete gameData.openableLootDropMap[DUNGEON_CHEST];
            delete gameData.itemDetailMap[DUNGEON_CHEST];
        }
    });

    test('a forced reading takes no box at 0 into a step, and calls the step a floor', async () => {
        await login();
        await settle();
        asOlderBuild();
        await logout();
        broken.throws();
        await login({ ready: false });
        for (let hour = 0; hour < 3; hour += 1) await nextHour();

        const point = points().at(-1);
        expect(points()).toHaveLength(2);
        expect(boxValue(movers.last)).toBe(0);
        // The seals' own revaluation only: the boxes' fall to 0 is in the raw line and in no step
        const sealChange = movers.last.rows.find((row) => row[1] === SEAL)[4] * (1 - 10);
        expect(point.marker.step).toBeCloseTo(sealChange, -1);
        expect(point.marker.floor).toContain(LAB_RULE);
    });

    test('one that recovers records the right value and one marker', async () => {
        await login();
        const now = boxValue(movers.last);
        await settle();
        const change = asOlderBuild();
        await logout();

        const spy = broken.throws();
        await login({ ready: false });
        await nextHour();
        expect(points()).toHaveLength(1);
        spy.mockRestore();
        await nextHour();
        await nextHour();

        expect(boxValue(movers.last)).toBeCloseTo(now, -1);
        const marked = points().filter((point) => point.marker);
        expect(marked).toHaveLength(1);
        expect(marked[0].marker.step).toBeCloseTo(-change, -1);
    });
});

describe('two characters', () => {
    test('each is marked from its own readings', async () => {
        await login();
        await settle();
        const first = asOlderBuild();
        await logout();

        state.characterId = 'char-2';
        state.items = [held(SKILLING, 5)];
        await login();
        expect(points()).toHaveLength(1);
        await settle();
        const second = asOlderBuild();
        await logout();
        await login();
        expect(points().at(-1).marker.step).toBeCloseTo(-second, -1);
        await logout();

        state.characterId = 'char-1';
        state.items = [held(COMBAT, 100), held(SKILLING, 100), held(SEAL, 10), held('/items/coin', 1_000_000)];
        await login();
        expect(points().at(-1).marker.step).toBeCloseTo(-first, -1);
    });
});
