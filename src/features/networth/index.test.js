/**
 * The networth coordinator's recalculations overlap — cooldown-delayed item
 * updates, the price-update debounce and manual refreshes all call
 * recalculate(), and each run yields to the browser throughout. Completion
 * order does not follow start order: the worker-failure fallback revalues a
 * run's whole worker group sequentially, so an older run can finish after a
 * newer one. These tests pin that a superseded run's result is discarded
 * rather than overwriting fresher prices in currentData and the displays.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const calculatorMock = vi.hoisted(() => ({
    GUILD_RATE_UNKNOWN_NOTE: 'no exchange rate yet — open the Guild Shop exchange to read it',
    calculateNetworth: vi.fn(),
    networthUnitValue: vi.fn(() => 0),
}));

const displayMock = vi.hoisted(() => ({
    header: { update: vi.fn(), setNetworthFeature: vi.fn(), initialize: vi.fn(), disable: vi.fn() },
    inventory: { update: vi.fn(), setNetworthFeature: vi.fn(), initialize: vi.fn(), disable: vi.fn() },
}));

vi.mock('./networth-calculator.js', () => calculatorMock);
vi.mock('./networth-display.js', () => ({
    networthHeaderDisplay: displayMock.header,
    networthInventoryDisplay: displayMock.inventory,
}));
const popupMock = vi.hoisted(() => ({ refresh: vi.fn(), close: vi.fn() }));
vi.mock('./networth-exclusion-popup.js', () => ({ default: popupMock }));
const configMock = vi.hoisted(() => ({
    isFeatureEnabled: () => true,
    getSetting: () => false,
    getSettingValue: () => 'ask',
    onSettingChange: vi.fn(),
    offSettingChange: vi.fn(),
}));

vi.mock('../../core/config.js', () => ({ default: configMock }));
const connectionMock = vi.hoisted(() => ({ connected: true }));
vi.mock('../../core/connection-state.js', () => ({
    default: { isConnected: () => connectionMock.connected },
}));
vi.mock('../../utils/performance-monitor.js', () => ({
    default: { enabled: false, span: (_g, _n, fn) => fn(), record: vi.fn() },
}));
vi.mock('../../utils/background-work.js', () => ({ runInBackground: vi.fn() }));
const dataManagerMock = vi.hoisted(() => ({
    on: vi.fn(),
    off: vi.fn(),
    characterId: 'char1',
    getCurrentCharacterId: vi.fn(function () {
        return this.characterId;
    }),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: dataManagerMock,
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('./networth-cache.js', () => ({ default: { clear: vi.fn(), checkAndInvalidate: vi.fn() } }));
vi.mock('../../utils/overlay-rows.js', () => ({ registerRow: vi.fn() }));
vi.mock('./networth-history.js', () => ({ default: { initialize: vi.fn(), disable: vi.fn() } }));
vi.mock('./networth-history-chart.js', () => ({
    default: { setNetworthFeature: vi.fn(), toggleModal: vi.fn(), closeModal: vi.fn() },
}));
vi.mock('./production-income-recorder.js', () => ({
    default: { initialize: vi.fn(), cleanup: vi.fn() },
    mergeProductionDays: (a) => a,
}));
vi.mock('./chest-opening-recorder.js', () => ({
    default: { initialize: vi.fn(), cleanup: vi.fn() },
    mergeChestOpeningDays: (a) => a,
}));
vi.mock('./combat-loot-recorder.js', () => ({
    default: { initialize: vi.fn(), cleanup: vi.fn() },
    mergeCombatLootDays: (a) => a,
}));
vi.mock('./item-flow-recorder.js', () => ({ default: { initialize: vi.fn(), cleanup: vi.fn() } }));
vi.mock('./gold-sources-panel.js', () => ({ default: { closeModal: vi.fn() } }));
vi.mock('./networth-exclusions.js', () => ({ initExclusions: vi.fn() }));
vi.mock('../../utils/networth-worker-manager.js', () => ({
    calculateItemValueBatch: vi.fn(),
    terminateItemValueWorkerPool: vi.fn(),
}));

import networthFeature from './index.js';

/** A deferred calculateNetworth result the test resolves by hand. */
function deferred(totalNetworth) {
    let resolve;
    const promise = new Promise((res) => {
        resolve = () => res({ totalNetworth, coins: 0 });
    });
    return { promise, resolve };
}

beforeEach(() => {
    calculatorMock.calculateNetworth.mockReset();
    displayMock.header.update.mockClear();
    displayMock.inventory.update.mockClear();
    popupMock.refresh.mockClear();
    networthFeature.currentData = null;
    networthFeature.isActive = false;
    networthFeature.recalcFlight = null;
    networthFeature.recalcQueued = false;
    dataManagerMock.characterId = 'char1';
    connectionMock.connected = true;
});

describe('a calculation that had nothing to price with', () => {
    const unavailable = { unavailable: true, totalNetworth: 0, coins: 0 };

    test('leaves the last good figures published and on screen', async () => {
        calculatorMock.calculateNetworth.mockResolvedValueOnce({ totalNetworth: 5_000_000, coins: 10 });
        await networthFeature.recalculate();
        displayMock.header.update.mockClear();
        displayMock.inventory.update.mockClear();
        popupMock.refresh.mockClear();

        calculatorMock.calculateNetworth.mockResolvedValueOnce(unavailable);
        await networthFeature.recalculate();

        expect(networthFeature.currentData.totalNetworth).toBe(5_000_000);
        expect(displayMock.header.update).not.toHaveBeenCalled();
        expect(displayMock.inventory.update).not.toHaveBeenCalled();
        expect(popupMock.refresh).not.toHaveBeenCalled();
    });

    test('publishes nothing when there was no earlier figure either', async () => {
        calculatorMock.calculateNetworth.mockResolvedValueOnce(unavailable);
        await networthFeature.recalculate();

        expect(networthFeature.currentData).toBeNull();
        expect(displayMock.header.update).not.toHaveBeenCalled();
    });
});

/**
 * calculateNetworth stand-in whose runs the test finishes by hand. Each run captures the inputs as they are
 * when it starts (`inputs.version`) and answers with them, so a test can tell which inputs a published
 * figure was priced from. `fail` makes the next run reject instead.
 */
function controlledRuns() {
    const inputs = { version: 1 };
    const runs = [];
    calculatorMock.calculateNetworth.mockImplementation(() => {
        const version = inputs.version;
        let settle;
        const promise = new Promise((resolve, reject) => {
            settle = { resolve: () => resolve({ totalNetworth: version, coins: 0 }), reject };
        });
        runs.push({ version, ...settle });
        return promise;
    });
    return { inputs, runs };
}

/** The published totals, in the order the header received them */
const publishedTotals = () => displayMock.header.update.mock.calls.map(([data]) => data.totalNetworth);

describe('overlapping recalculations', () => {
    test('triggers during a run coalesce into one rerun priced from the newest inputs', async () => {
        vi.useFakeTimers();
        try {
            networthFeature.isActive = true;
            configMock.onSettingChange.mockClear();
            dataManagerMock.on.mockClear();
            networthFeature.setupEventListeners();
            const settingHandler = configMock.onSettingChange.mock.calls[0][1];
            const valueMapHandler = dataManagerMock.on.mock.calls.find(
                ([event]) => event === 'market_item_values_updated'
            )[1];
            const { inputs, runs } = controlledRuns();

            const first = networthFeature.recalculate();
            expect(runs).toHaveLength(1);

            // Three triggers through three real paths while the first run is in flight
            inputs.version = 2;
            settingHandler(); // a valuation setting changed: immediate
            inputs.version = 3;
            valueMapHandler(); // the game's value map refreshed: 1 s debounce
            await vi.advanceTimersByTimeAsync(1100);
            inputs.version = 4;
            const manual = networthFeature.recalculate(); // a manual refresh
            expect(runs).toHaveLength(1);

            runs[0].resolve();
            await vi.advanceTimersByTimeAsync(0);
            // Exactly one rerun, and it read the newest inputs
            expect(runs).toHaveLength(2);
            expect(runs[1].version).toBe(4);
            // The first run was overtaken by inputs that changed under it: never shown
            expect(publishedTotals()).toEqual([]);

            runs[1].resolve();
            await first;
            await manual;
            expect(publishedTotals()).toEqual([4]);
            expect(networthFeature.currentData.totalNetworth).toBe(4);
            expect(calculatorMock.calculateNetworth).toHaveBeenCalledTimes(2);
        } finally {
            networthFeature.disable();
            vi.useRealTimers();
        }
    });

    test('a caller landing on a run in flight waits for the rerun, not just the run', async () => {
        const { inputs, runs } = controlledRuns();
        const first = networthFeature.recalculate();
        inputs.version = 2;
        let secondSettled = false;
        const second = networthFeature.recalculate().then(() => (secondSettled = true));

        runs[0].resolve();
        await vi.waitFor(() => expect(runs).toHaveLength(2));
        expect(secondSettled).toBe(false);

        runs[1].resolve();
        await second;
        await first;
        expect(networthFeature.currentData.totalNetworth).toBe(2);
    });

    test('a steady stream of triggers still publishes every other run', async () => {
        const { inputs, runs } = controlledRuns();
        const chain = networthFeature.recalculate();

        inputs.version = 2;
        networthFeature.recalculate();
        runs[0].resolve(); // overtaken: skipped
        await vi.waitFor(() => expect(runs).toHaveLength(2));

        inputs.version = 3;
        networthFeature.recalculate();
        runs[1].resolve(); // overtaken too, but the run before it was already skipped: shown
        await vi.waitFor(() => expect(runs).toHaveLength(3));
        expect(publishedTotals()).toEqual([2]);

        runs[2].resolve();
        await chain;
        expect(publishedTotals()).toEqual([2, 3]);
    });

    test('under steady triggers every caller settles at the first publish covering its trigger', async () => {
        const { inputs, runs } = controlledRuns();
        const settled = [];
        const track = (name, promise) => promise.then(() => settled.push(name));

        const first = track('first', networthFeature.recalculate());
        inputs.version = 2;
        const second = track('second', networthFeature.recalculate());
        runs[0].resolve(); // overtaken: skipped, nobody is settled by it
        await vi.waitFor(() => expect(runs).toHaveLength(2));
        await Promise.resolve();
        expect(settled).toEqual([]);

        inputs.version = 3;
        const third = track('third', networthFeature.recalculate());
        runs[1].resolve(); // published: covers the first two triggers, though a third run is already queued
        await vi.waitFor(() => expect(runs).toHaveLength(3));
        await first;
        await second;
        expect(settled).toEqual(['first', 'second']);
        expect(publishedTotals()).toEqual([2]);

        runs[2].resolve();
        await third;
        expect(settled).toEqual(['first', 'second', 'third']);
    });

    test('going offline with a rerun queued publishes the finished run instead of dropping both', async () => {
        const { inputs, runs } = controlledRuns();
        const chain = networthFeature.recalculate();
        inputs.version = 2;
        networthFeature.recalculate();

        connectionMock.connected = false;
        runs[0].resolve();
        await chain;

        // The rerun cannot start offline, so the run that did finish is the newest figure there is
        expect(runs).toHaveLength(1);
        expect(publishedTotals()).toEqual([1]);
        expect(networthFeature.recalcFlight).toBeNull();
    });

    test('runs that finish in start order both land', async () => {
        const { inputs, runs } = controlledRuns();

        const firstRun = networthFeature.recalculate();
        runs[0].resolve();
        await firstRun;
        expect(networthFeature.currentData.totalNetworth).toBe(1);

        inputs.version = 2;
        const secondRun = networthFeature.recalculate();
        runs[1].resolve();
        await secondRun;
        expect(networthFeature.currentData.totalNetworth).toBe(2);
        expect(displayMock.header.update).toHaveBeenCalledTimes(2);
    });
});

describe('a run that throws', () => {
    test('still lets the rerun queued behind it go ahead', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const { inputs, runs } = controlledRuns();
            const chain = networthFeature.recalculate();
            inputs.version = 2;
            networthFeature.recalculate();

            runs[0].reject(new Error('worker pool died'));
            await vi.waitFor(() => expect(runs).toHaveLength(2));
            runs[1].resolve();
            await chain;

            expect(publishedTotals()).toEqual([2]);
            expect(networthFeature.recalcFlight).toBeNull();
        } finally {
            errors.mockRestore();
        }
    });

    test('with nothing queued, releases the chain so the next trigger runs', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const { runs } = controlledRuns();
            const chain = networthFeature.recalculate();
            runs[0].reject(new Error('boom'));
            await chain;
            expect(networthFeature.recalcFlight).toBeNull();

            const next = networthFeature.recalculate();
            expect(runs).toHaveLength(2);
            runs[1].resolve();
            await next;
            expect(networthFeature.currentData.totalNetworth).toBe(1);
        } finally {
            errors.mockRestore();
        }
    });
});

describe('a character switch mid-recalculation', () => {
    test('a run in flight when the feature is disabled does not refill currentData', async () => {
        const inFlight = deferred(111);
        calculatorMock.calculateNetworth.mockReturnValueOnce(inFlight.promise);

        const run = networthFeature.recalculate();
        networthFeature.disable();

        inFlight.resolve();
        await run;

        // The figure belongs to the character that has just been left
        expect(networthFeature.currentData).toBeNull();
        expect(displayMock.header.update).not.toHaveBeenCalled();
    });

    test("the departing character's queued rerun is dropped and the next character's run starts at once", async () => {
        const { inputs, runs } = controlledRuns();
        const departing = networthFeature.recalculate();
        networthFeature.recalculate(); // a rerun queued for the departing character

        networthFeature.disable();
        dataManagerMock.characterId = 'char2';
        inputs.version = 2;
        // The arriving character's first trigger does not wait behind the departing chain
        const arriving = networthFeature.recalculate();
        expect(runs).toHaveLength(2);

        runs[1].resolve();
        await arriving;
        expect(networthFeature.currentData.totalNetworth).toBe(2);

        // The departing run finishes last: nothing of it lands, its rerun never runs, and it leaves the
        // arriving chain's handle alone
        const arrivingFlight = networthFeature.recalcFlight;
        runs[0].resolve();
        await departing;
        expect(runs).toHaveLength(2);
        expect(networthFeature.currentData.totalNetworth).toBe(2);
        expect(publishedTotals()).toEqual([2]);
        expect(networthFeature.recalcFlight).toBe(arrivingFlight);
    });

    test('a character change under a run without a teardown reprices the character now loaded', async () => {
        const { inputs, runs } = controlledRuns();
        const chain = networthFeature.recalculate();

        dataManagerMock.characterId = 'char2';
        inputs.version = 2;
        runs[0].resolve();
        await vi.waitFor(() => expect(runs).toHaveLength(2));
        expect(publishedTotals()).toEqual([]);

        runs[1].resolve();
        await chain;
        expect(publishedTotals()).toEqual([2]);
    });
});

describe('the game value map refreshing', () => {
    const handlerFor = (event) => dataManagerMock.on.mock.calls.filter(([name]) => name === event).at(-1)?.[1];

    test('re-prices in both value-source modes and is removed on disable', async () => {
        vi.useFakeTimers();
        const original = configMock.getSettingValue;
        try {
            configMock.getSettingValue = () => 'officialValue';
            networthFeature.isActive = true;
            calculatorMock.calculateNetworth.mockReset();
            calculatorMock.calculateNetworth.mockResolvedValue({ totalNetworth: 1, coins: 0 });
            dataManagerMock.on.mockClear();
            networthFeature.setupEventListeners();

            const handler = handlerFor('market_item_values_updated');
            expect(handler).toBeTypeOf('function');
            handler();
            await vi.advanceTimersByTimeAsync(1100);
            expect(calculatorMock.calculateNetworth).toHaveBeenCalledTimes(1);

            // Order-book mode re-prices too: reconcileBook fills empty books and clamps stale quotes from the map
            configMock.getSettingValue = () => 'orderBook';
            handler();
            await vi.advanceTimersByTimeAsync(1100);
            expect(calculatorMock.calculateNetworth).toHaveBeenCalledTimes(2);

            dataManagerMock.off.mockClear();
            networthFeature.disable();
            expect(dataManagerMock.off).toHaveBeenCalledWith('market_item_values_updated', handler);
        } finally {
            configMock.getSettingValue = original;
            networthFeature.isActive = false;
            vi.useRealTimers();
        }
    });
});

describe('the expected-value calculator becoming ready', () => {
    test('re-prices net worth, and is removed on disable', async () => {
        vi.useFakeTimers();
        try {
            networthFeature.isActive = true;
            calculatorMock.calculateNetworth.mockReset();
            calculatorMock.calculateNetworth.mockResolvedValue({ totalNetworth: 1, coins: 0 });
            dataManagerMock.on.mockClear();
            networthFeature.setupEventListeners();

            const handler = dataManagerMock.on.mock.calls
                .filter(([n]) => n === 'expected_value_initialized')
                .at(-1)?.[1];
            expect(handler).toBeTypeOf('function');
            handler({ timestamp: 1 });
            await vi.advanceTimersByTimeAsync(1100);
            expect(calculatorMock.calculateNetworth).toHaveBeenCalledTimes(1);

            dataManagerMock.off.mockClear();
            networthFeature.disable();
            expect(dataManagerMock.off).toHaveBeenCalledWith('expected_value_initialized', handler);
        } finally {
            networthFeature.isActive = false;
            vi.useRealTimers();
        }
    });
});

describe('pricing settings', () => {
    test('a newly captured guild token exchange rate re-prices net worth', async () => {
        const target = new EventTarget();
        vi.stubGlobal('window', target);
        try {
            networthFeature.isActive = true;
            networthFeature.currentData = { totalNetworth: 10, coins: 0 };
            networthFeature.setupEventListeners();
            calculatorMock.calculateNetworth.mockResolvedValueOnce({ totalNetworth: 77, coins: 0 });
            target.dispatchEvent(new Event('toolasha:guild-token-exchange-changed'));
            await vi.waitFor(() => expect(networthFeature.currentData.totalNetworth).toBe(77));
        } finally {
            networthFeature.isActive = false;
            vi.unstubAllGlobals();
        }
    });

    test('settings that affect valuation invoke recalculation and publish the new total', async () => {
        networthFeature.isActive = true;
        networthFeature.currentData = { totalNetworth: 10, coins: 0 };
        configMock.onSettingChange.mockClear();
        networthFeature.setupEventListeners();

        const keys = configMock.onSettingChange.mock.calls.map(([key]) => key);
        expect(keys).toContain('networth_pricingMode');
        expect(keys).toContain('networth_valueSource');
        const handlerFor = (key) =>
            configMock.onSettingChange.mock.calls.find(([registeredKey]) => registeredKey === key)?.[1];
        const keysThatReprice = [
            'networth_pricingMode',
            'networth_valueSource',
            'networth_highEnhancementUseCost',
            'networth_highEnhancementMinLevel',
            'networth_includeCowbells',
            'networth_includeTaskTokens',
            'networth_includeLabyrinthTokens',
            'networth_includeGuildTokens',
            'networth_abilityBooksAsInventory',
            'guildTokenCreditRate',
            'profitCalc_pricingMode',
            'profitCalc_patientTickSell',
            'enhanceSim_baseItemCraftingCost',
        ];
        for (const [index, key] of keysThatReprice.entries()) {
            calculatorMock.calculateNetworth.mockResolvedValueOnce({ totalNetworth: 20 + index, coins: 0 });
            handlerFor(key)();
            await vi.waitFor(() => expect(networthFeature.currentData.totalNetworth).toBe(20 + index));
        }
        expect(calculatorMock.calculateNetworth).toHaveBeenCalledTimes(keysThatReprice.length);
        networthFeature.isActive = false;
    });

    test('the Iron Cow valuation re-prices net worth with the same handler as the pricing mode', () => {
        configMock.onSettingChange.mockClear();
        networthFeature.setupEventListeners();

        const calls = configMock.onSettingChange.mock.calls;
        const handlerFor = (key) => calls.find(([k]) => k === key)?.[1];
        // Switching Market / Vendor / Best on an Iron Cow character used to leave
        // net worth on the old figure until an unrelated item or price update
        expect(handlerFor('profitCalc_ironCowValuation')).toBeTypeOf('function');
        expect(handlerFor('profitCalc_ironCowValuation')).toBe(handlerFor('networth_pricingMode'));
    });

    test('Iron Cow valuation setting invokes recalculation', async () => {
        networthFeature.isActive = true;
        networthFeature.currentData = { totalNetworth: 10, coins: 0 };
        configMock.onSettingChange.mockClear();
        networthFeature.setupEventListeners();

        calculatorMock.calculateNetworth.mockResolvedValueOnce({ totalNetworth: 25, coins: 0 });
        const handler = configMock.onSettingChange.mock.calls.find(
            ([key]) => key === 'profitCalc_ironCowValuation'
        )?.[1];
        handler();
        await vi.waitFor(() => expect(networthFeature.currentData.totalNetworth).toBe(25));
        expect(calculatorMock.calculateNetworth).toHaveBeenCalledTimes(1);
        networthFeature.isActive = false;
    });
});
