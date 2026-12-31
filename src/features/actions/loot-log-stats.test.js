/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach } from 'vitest';

import dataManager from '../../core/data-manager.js';
import { getItemPrices, getItemPriceInfo } from '../../utils/market-data.js';
import { getActionEfficiencyContext } from '../../utils/efficiency.js';
import { MARKET_TAX } from '../../utils/profit-constants.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import {
    LootLogStats,
    buildLootLogRows,
    buildLootLogSummaryText,
    buildLootLogChatLine,
    LOOT_LOG_CSV_COLUMNS,
} from './loot-log-stats.js';
import lootLogHistory from './loot-log-history.js';
import { resolveCurrencyValue, isCurrencyValueGuessed } from './loot-log-currency.js';
import { showToast } from '../../utils/toast.js';
import { utf8Length } from '../../utils/chat-fill.js';

vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null, on: vi.fn(), off: vi.fn() } }));
vi.mock('../combat-stats/combat-session-history.js', () => ({
    sessionsRevision: () => 'c1:0',
    loadSessionsWithStatus: async () => ({ sessions: [], ok: true }),
}));
vi.mock('../../utils/key-cost.js', () => ({
    KEY_PRICING_SETTING: 'profitCalc_keyPricingMode',
    describeKeyCost: () => null,
    resolveKeyPricing: () => ({ basis: 'market' }),
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({ default: { getLastRun: () => null } }));
vi.mock('../../utils/toast.js', () => ({ showToast: vi.fn() }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn(),
        getSettingValue: vi.fn(),
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
        COLOR_GOLD: '#ff0',
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: vi.fn() },
}));

vi.mock('../../core/websocket.js', () => ({
    default: { on: vi.fn(), off: vi.fn() },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: vi.fn(),
        getItemDetails: vi.fn(),
        getInitClientData: vi.fn(),
    },
}));

// Every other test in this file drives gathering quantity through the
// `gatheringQuantityFor`/`_gatheringEfficiencyContext` override points instead
// of exercising the real efficiency pipeline (gear, drinks, achievements, buffs
// — a lot to stand up realistically). This mock only matters for the cache
// tests below, which need to control what a re-read returns.
vi.mock('../../utils/efficiency.js', () => ({
    gourmetBonusFor: () => 0,
    getActionEfficiencyContext: vi.fn(),
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => () => {},
    getPricingMode: () => 'ask',
    getItemPrices: vi.fn(),
    getItemPriceInfo: vi.fn(() => ({ price: null, source: null, estimated: false })),
}));

vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        isInitialized: false,
        calculateExpectedValue: vi.fn(),
        calculateFirmContainerValue: vi.fn(),
    },
}));

vi.mock('./loot-log-currency.js', () => ({
    resolveCurrencyValue: vi.fn(() => null),
    isCurrencyValueGuessed: vi.fn(() => false),
}));

vi.mock('./loot-log-history.js', () => ({
    default: {
        mergeAndSave: vi.fn(),
        getHistoricalEntries: vi.fn(),
        deleteEntry: vi.fn(async () => undefined),
        _charId: vi.fn(() => 'char-1'),
        _load: vi.fn(async () => []),
        _save: vi.fn(),
    },
}));
// The enhancing summary only needs two pricing functions from here; mock them so
// the test does not pull the whole enhancement bundle's transitive imports.
const enhancing = vi.hoisted(() => ({
    material: vi.fn(() => 0),
    // Whether every material quote comes back flagged partial (a craft-priced input with an unpriced recipe input)
    materialPartial: false,
    protection: vi.fn(() => ({ price: 0 })),
    calculateEnhancement: null,
}));
vi.mock('../enhancement/untradable-cape-value.js', () => ({ getUntradableCapeValue: () => null }));
vi.mock('../../utils/refined-item-cost.js', () => ({
    priceInputWithRefinementFallback: () => ({ price: 0, basis: null, unpriced: true }),
}));
vi.mock('../../utils/untradable-cape.js', () => ({ isUntradableCape: () => false }));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    getEnhancementMaterialPrice: (...args) => enhancing.material(...args),
    getCheapestProtectionPrice: (...args) => enhancing.protection(...args),
}));
// The live Enhancement Tracker's material rule, which the loot log shares
vi.mock('../../utils/patient-tick.js', () => ({
    PATIENT_TICK_SETTING_KEYS: ['profitCalc_patientTickBuy', 'profitCalc_patientTickSell'],
}));
vi.mock('../../utils/enhancement-input-pricing.js', () => ({
    priceMaterial: (...args) => ({ price: enhancing.material(...args), partial: enhancing.materialPartial }),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    enhancementCalculator: () =>
        enhancing.calculateEnhancement ? { calculateEnhancement: enhancing.calculateEnhancement } : null,
    enhancementConfig: () => (enhancing.calculateEnhancement ? { getEnhancingParams: () => ({}) } : null),
}));

describe('the loot log prices enhancing the way the live Enhancement Tracker does', () => {
    const itemDetailMap = {
        '/items/sword': { itemLevel: 10, enhancementCosts: [{ itemHrid: '/items/shard', count: 1 }] },
    };
    const render = () => {
        enhancing.calculateEnhancement = () => ({ attempts: 6, protectionCount: 1 });
        dataManager.getInitClientData.mockReturnValue({ itemDetailMap });
        try {
            const div = document.createElement('div');
            new LootLogStats().injectEnhancingSummary(div, {
                drops: { '/items/sword::0': 5, '/items/sword::1': 1 },
                actionCount: 6,
            });
            return div.textContent;
        } finally {
            enhancing.calculateEnhancement = null;
        }
    };

    test('materials and protection use the profit mode, with no side forced', () => {
        enhancing.material.mockClear();
        enhancing.protection.mockClear();
        render();
        expect(enhancing.material).toHaveBeenCalledWith('/items/shard');
        expect(enhancing.protection).toHaveBeenCalledWith('/items/sword');
    });

    test('the finished item is valued on the profit Sell side, and an estimate is no value', () => {
        const values = [];
        const spy = vi.fn((hrid, options) => {
            values.push([hrid, options]);
            return { price: 5000, source: 'book', estimated: false };
        });
        getItemPriceInfo.mockImplementation(spy);
        try {
            render();
            expect(values.length).toBeGreaterThan(0);
            for (const [, options] of values) {
                expect(options).toMatchObject({ context: 'profit', side: 'sell' });
            }
            // A real sale price does book a profit line
            expect(render()).not.toContain('no +1 price');

            // A sale price that is only the value map's estimate leaves the profit unknown, not booked
            getItemPriceInfo.mockImplementation(() => ({ price: 9000, source: 'value', estimated: true }));
            expect(render()).toContain('Profit: no +1 price');
        } finally {
            getItemPriceInfo.mockImplementation(() => ({ price: null, source: null, estimated: false }));
        }
    });
});

describe('a partial protection price is shown as a floor', () => {
    const summaryText = (protection) => {
        enhancing.calculateEnhancement = () => ({ attempts: 6, protectionCount: 2 });
        enhancing.protection.mockReturnValue(protection);
        enhancing.material.mockReturnValue(10);
        dataManager.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/sword': { itemLevel: 10, enhancementCosts: [{ itemHrid: '/items/shard', count: 1 }] },
            },
        });
        try {
            const div = document.createElement('div');
            new LootLogStats().injectEnhancingSummary(div, {
                drops: { '/items/sword::0': 5, '/items/sword::1': 1 },
                actionCount: 6,
            });
            return div.textContent;
        } finally {
            enhancing.calculateEnhancement = null;
            enhancing.protection.mockReturnValue({ price: 0 });
            enhancing.material.mockReturnValue(0);
        }
    };

    test('flagged when the protection quote is partial, silent when it is whole', () => {
        expect(summaryText({ price: 5000, partial: true })).toContain('protection price is a floor');
        expect(summaryText({ price: 5000, partial: false })).not.toContain('protection price is a floor');
        expect(summaryText({ price: 5000 })).not.toContain('protection price is a floor');
    });
});

describe('a partial or unpriced material is shown as a floor, not a firm cost', () => {
    const run = (materialPrice, partial, drops = { '/items/sword::0': 5, '/items/sword::1': 1 }) => {
        enhancing.calculateEnhancement = () => ({ attempts: 6, protectionCount: 0 });
        enhancing.protection.mockReturnValue({ price: 0 });
        enhancing.material.mockReturnValue(materialPrice);
        enhancing.materialPartial = partial;
        dataManager.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/sword': { itemLevel: 10, enhancementCosts: [{ itemHrid: '/items/shard', count: 1 }] },
            },
        });
        try {
            const div = document.createElement('div');
            const stats = new LootLogStats();
            stats.injectEnhancingSummary(div, { drops, actionCount: 6, characterActionId: 7 });
            return { text: div.textContent, stats };
        } finally {
            enhancing.calculateEnhancement = null;
            enhancing.material.mockReturnValue(0);
            enhancing.materialPartial = false;
        }
    };

    test('a partial material quote says the material price is a floor', () => {
        expect(run(10, true).text).toContain('material price is a floor');
    });

    test('a whole material quote does not', () => {
        expect(run(10, false).text).not.toContain('material price is a floor');
    });

    test('an unpriced material is flagged as unpriced', () => {
        expect(run(0, false).text).toContain('a material has no price');
    });

    test('the merged panel carries the floor note from any run', () => {
        const { stats } = run(10, true);
        const entry = stats.enhSummaries.get('7');
        stats.enhSummaries.set('8', entry);
        stats.enhSelected = new Set(['7', '8']);
        const container = document.createElement('div');
        document.body.appendChild(container);
        const merged = { ...entry.summary, runs: 2, successes: 1, materialsPartial: true };
        expect(stats.buildMergedSummaryHtml(merged, 'Sword')).toContain('material price is a floor');
        container.remove();
    });
});

describe('a partial protection price still flags a run whose protections were used', () => {
    test('floor note shows when the model expects none but the drops show some were spent', () => {
        // Expected protections 0 (the model says none), yet the level counts show three were burned.
        enhancing.calculateEnhancement = () => ({ attempts: 6, protectionCount: 0 });
        enhancing.protection.mockReturnValue({ price: 5000, partial: true });
        enhancing.material.mockReturnValue(10);
        dataManager.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/sword': { itemLevel: 10, enhancementCosts: [{ itemHrid: '/items/shard', count: 1 }] },
            },
        });
        try {
            const div = document.createElement('div');
            new LootLogStats().injectEnhancingSummary(div, {
                drops: { '/items/sword::2': 3 },
                actionCount: 3,
            });
            expect(div.textContent).toContain('protection price is a floor');
        } finally {
            enhancing.calculateEnhancement = null;
            enhancing.protection.mockReturnValue({ price: 0 });
            enhancing.material.mockReturnValue(0);
        }
    });
});

describe('LootLogStats.calculateExpectedRunValue', () => {
    let stats;

    beforeEach(() => {
        vi.clearAllMocks();
        expectedValueCalculator.isInitialized = false;
        stats = new LootLogStats();
    });

    test('returns null without an actionHrid or actionCount', () => {
        expect(stats.calculateExpectedRunValue(null, 10)).toBeNull();
        expect(stats.calculateExpectedRunValue('/actions/foraging/x', 0)).toBeNull();
    });

    test('returns null when the action has no drop table (e.g. production)', () => {
        dataManager.getActionDetails.mockReturnValue({});

        expect(stats.calculateExpectedRunValue('/actions/cooking/donut', 50)).toBeNull();
    });

    test('computes expected ask/bid totals from drop rate x average count x actions', () => {
        dataManager.getActionDetails.mockReturnValue({
            dropTable: [{ itemHrid: '/items/log', dropRate: 0.5, minCount: 2, maxCount: 4 }],
        });
        getItemPrices.mockReturnValue({ ask: 100, bid: 80 });

        const result = stats.calculateExpectedRunValue('/actions/woodcutting/tree', 20);

        // avgCount = 3, expectedCount = 0.5 * 3 * 20 = 30
        expect(result.askExpected).toBeCloseTo(30 * 100, 6);
        expect(result.bidExpected).toBeCloseTo(30 * 80, 6);
    });

    test('scales the expected count by the gathering quantity the character gathers at', () => {
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/woodcutting',
            dropTable: [{ itemHrid: '/items/log', dropRate: 0.5, minCount: 2, maxCount: 4 }],
        });
        getItemPrices.mockReturnValue({ ask: 100, bid: 80 });
        stats.gatheringQuantityFor = () => 0.25;

        const result = stats.calculateExpectedRunValue('/actions/woodcutting/tree', 20);

        // 0.5 * 3 * 1.25 * 20 = 37.5 logs
        expect(result.askExpected).toBeCloseTo(37.5 * 100, 6);
        expect(result.bidExpected).toBeCloseTo(37.5 * 80, 6);
    });

    test('Abundance multiplies the expectation by (1 + 2 x chance) on top of the gathering quantity', () => {
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/woodcutting',
            dropTable: [{ itemHrid: '/items/log', dropRate: 0.5, minCount: 2, maxCount: 4 }],
        });
        getItemPrices.mockReturnValue({ ask: 100, bid: 80 });
        stats.gatheringQuantityFor = () => 0.25;
        stats.abundanceFor = () => 0.04;

        const result = stats.calculateExpectedRunValue('/actions/woodcutting/tree', 20);

        // 0.5 * 3 * 1.25 * 1.08 * 20 = 40.5 logs
        expect(result.askExpected).toBeCloseTo(40.5 * 100, 6);
        expect(result.bidExpected).toBeCloseTo(40.5 * 80, 6);
    });

    test('reads the chance off the efficiency context, and a non-gathering action has none', () => {
        getActionEfficiencyContext.mockReturnValueOnce({
            totalGathering: 0.1,
            efficiencyMultiplier: 1,
            processingBonus: 0,
            abundance: 0.03,
        });
        expect(stats.abundanceFor({ type: '/action_types/woodcutting' })).toBe(0.03);
        expect(stats.abundanceFor({ type: '/action_types/cooking' })).toBe(0);
    });

    test('values coin drops at face value without a market lookup', () => {
        dataManager.getActionDetails.mockReturnValue({
            dropTable: [{ itemHrid: '/items/coin', dropRate: 1, minCount: 10, maxCount: 10 }],
        });

        const result = stats.calculateExpectedRunValue('/actions/foraging/x', 5);

        expect(result.askExpected).toBe(50);
        expect(result.bidExpected).toBe(50);
        expect(getItemPrices).not.toHaveBeenCalled();
    });

    test('prices openable drops via expected value when the calculator is ready', () => {
        expectedValueCalculator.isInitialized = true;
        dataManager.getActionDetails.mockReturnValue({
            dropTable: [{ itemHrid: '/items/chest', dropRate: 0.1, minCount: 1, maxCount: 1 }],
        });
        dataManager.getItemDetails.mockReturnValue({ isOpenable: true });
        expectedValueCalculator.calculateExpectedValue.mockReturnValue({ expectedValue: 500 });

        const result = stats.calculateExpectedRunValue('/actions/foraging/x', 10);

        // expectedCount = 0.1 * 1 * 10 = 1, value = 500 per chest
        expect(result.askExpected).toBeCloseTo(500, 6);
        expect(getItemPrices).not.toHaveBeenCalled();
    });

    test('returns null when no drop in the table resolves to a price', () => {
        dataManager.getActionDetails.mockReturnValue({
            dropTable: [{ itemHrid: '/items/unpriced', dropRate: 0.5, minCount: 1, maxCount: 1 }],
        });
        getItemPrices.mockReturnValue(null);

        expect(stats.calculateExpectedRunValue('/actions/foraging/x', 10)).toBeNull();
    });

    test('skips drops with no drop chance or zero average count', () => {
        dataManager.getActionDetails.mockReturnValue({
            dropTable: [
                { itemHrid: '/items/a', dropRate: 0, minCount: 1, maxCount: 1 },
                { itemHrid: '/items/b', dropRate: 1, minCount: 0, maxCount: 0 },
            ],
        });

        expect(stats.calculateExpectedRunValue('/actions/foraging/x', 10)).toBeNull();
        expect(getItemPrices).not.toHaveBeenCalled();
    });

    test('a fully Processing-converted run expects the processed item, not the raw it consumed', () => {
        const milking = {
            type: '/action_types/milking',
            dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 2, maxCount: 2 }],
        };
        dataManager.getActionDetails.mockReturnValue(milking);
        dataManager.getInitClientData.mockReturnValue({
            actionDetailMap: {
                '/actions/milking/cow': milking,
                '/actions/cheesesmithing/cheese': {
                    type: '/action_types/cheesesmithing',
                    inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                },
            },
        });
        getItemPrices.mockImplementation((hrid) =>
            hrid === '/items/milk' ? { ask: 10, bid: 8 } : { ask: 50, bid: 40 }
        );
        // Every completion rolls exactly 2 milk (no gathering quantity, no
        // efficiency repeats) and Processing procs every time, so every milk
        // this run rolls becomes cheese — none of it should price as milk.
        stats._gatheringEfficiencyContext = () => ({ totalGathering: 0, efficiencyMultiplier: 1, processingBonus: 1 });

        const result = stats.calculateExpectedRunValue('/actions/milking/cow', 100);

        // 100 completions x 1 cheese each, priced as cheese; no raw milk left over.
        // Pricing the same 100 completions as raw milk instead (the old bug) would
        // have read 100 x 2 x 10 = 2000 ask, less than half this.
        expect(result.askExpected).toBeCloseTo(100 * 50, 6);
        expect(result.bidExpected).toBeCloseTo(100 * 40, 6);
    });

    test('a partly Processing-converted run expects a mix of processed and remaining raw', () => {
        const milking = {
            type: '/action_types/milking',
            dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 2, maxCount: 2 }],
        };
        dataManager.getActionDetails.mockReturnValue(milking);
        dataManager.getInitClientData.mockReturnValue({
            actionDetailMap: {
                '/actions/milking/cow': milking,
                '/actions/cheesesmithing/cheese': {
                    type: '/action_types/cheesesmithing',
                    inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                },
            },
        });
        getItemPrices.mockImplementation((hrid) =>
            hrid === '/items/milk' ? { ask: 10, bid: 8 } : { ask: 50, bid: 40 }
        );
        // Processing only procs half the time; the rest of the milk stays milk.
        stats._gatheringEfficiencyContext = () => ({
            totalGathering: 0,
            efficiencyMultiplier: 1,
            processingBonus: 0.5,
        });

        const result = stats.calculateExpectedRunValue('/actions/milking/cow', 100);

        // 200 milk rolled; 50 completions' worth (100 milk) becomes 50 cheese,
        // the other 100 milk stays milk.
        expect(result.askExpected).toBeCloseTo(50 * 50 + 100 * 10, 6);
        expect(result.bidExpected).toBeCloseTo(50 * 40 + 100 * 8, 6);
    });
});

describe('LootLogStats processing-conversions memoization', () => {
    // A loot-log render calls processingConversionsFor once per rendered row —
    // hundreds in the visible list, thousands walking history — and it used to
    // rescan the whole actionDetailMap every time. This pins the map down to one
    // scan per game-data load rather than one per row.
    let stats;

    beforeEach(() => {
        vi.clearAllMocks();
        stats = new LootLogStats();
    });

    test('reuses the same conversions map while actionDetailMap keeps its identity', () => {
        const actionDetailMap = {
            '/actions/cheesesmithing/cheese': {
                type: '/action_types/cheesesmithing',
                inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
        };
        dataManager.getInitClientData.mockReturnValue({ actionDetailMap });

        const first = stats._processingConversions();
        const second = stats._processingConversions();

        expect(second).toBe(first);
        expect(first.get('/items/milk')).toEqual({ outputItemHrid: '/items/cheese', conversionRatio: 2 });
    });

    test('a new actionDetailMap identity (game data reloaded) rebuilds it', () => {
        const first = { '/actions/a': { type: '/action_types/crafting', inputItems: [], outputItems: [] } };
        dataManager.getInitClientData.mockReturnValue({ actionDetailMap: first });
        const firstMap = stats._processingConversions();

        const second = { '/actions/a': { type: '/action_types/crafting', inputItems: [], outputItems: [] } };
        dataManager.getInitClientData.mockReturnValue({ actionDetailMap: second });
        const secondMap = stats._processingConversions();

        expect(secondMap).not.toBe(firstMap);
    });
});

describe('LootLogStats gathering-context cache invalidation', () => {
    // The gathering-efficiency cache is keyed on the action object, which never
    // itself changes — so unlike processingConversions (keyed on actionDetailMap,
    // which really is static), this one must be reset on a schedule, or a gear,
    // drink, achievement or buff change made after the first read is never seen
    // again for the rest of the page's life.
    let stats;
    const actionDetail = { type: '/action_types/milking', dropTable: [] };

    beforeEach(() => {
        vi.clearAllMocks();
        stats = new LootLogStats();
        dataManager.getActionDetails.mockReturnValue(actionDetail);
        dataManager.getInitClientData.mockReturnValue({});
    });

    test('a render pass reset picks up a loadout change the cache would otherwise hide', () => {
        getActionEfficiencyContext
            .mockReturnValueOnce({ totalGathering: 0.1, efficiencyMultiplier: 1, processingBonus: 0 })
            .mockReturnValueOnce({ totalGathering: 0.5, efficiencyMultiplier: 1, processingBonus: 0 });

        expect(stats.gatheringQuantityFor(actionDetail)).toBeCloseTo(0.1, 6);
        // Same action object, second read: without the fix this returns the
        // first (now stale) loadout's reading forever
        expect(stats.gatheringQuantityFor(actionDetail)).toBeCloseTo(0.1, 6);
        expect(getActionEfficiencyContext).toHaveBeenCalledTimes(1);

        // A fresh loot_log_updated wave is exactly the point a loadout change
        // (new tea, swapped gear, an achievement popping) should be picked up
        stats.handleLootLogUpdate({ lootLog: [] });

        expect(stats.gatheringQuantityFor(actionDetail)).toBeCloseTo(0.5, 6);
        expect(getActionEfficiencyContext).toHaveBeenCalledTimes(2);
    });

    test('a visible-rows pass also resets it', () => {
        getActionEfficiencyContext
            .mockReturnValueOnce({ totalGathering: 0.2, efficiencyMultiplier: 1, processingBonus: 0 })
            .mockReturnValueOnce({ totalGathering: 0.4, efficiencyMultiplier: 1, processingBonus: 0 });

        expect(stats.gatheringQuantityFor(actionDetail)).toBeCloseTo(0.2, 6);

        stats.processVisibleRows();

        expect(stats.gatheringQuantityFor(actionDetail)).toBeCloseTo(0.4, 6);
        expect(getActionEfficiencyContext).toHaveBeenCalledTimes(2);
    });

    test('processingConversions stays cached across a render-pass reset — it does not depend on the loadout', () => {
        dataManager.getInitClientData.mockReturnValue({ actionDetailMap: {} });
        const before = stats._processingConversions();

        stats.handleLootLogUpdate({ lootLog: [] });

        expect(stats._processingConversions()).toBe(before);
    });
});

describe('LootLogStats.getModelPrice', () => {
    let stats;

    beforeEach(() => {
        vi.clearAllMocks();
        expectedValueCalculator.isInitialized = false;
        stats = new LootLogStats();
    });

    test('coins are face value without a market lookup', () => {
        expect(stats.getModelPrice('/items/coin')).toBe(1);
        expect(getItemPrices).not.toHaveBeenCalled();
    });

    test('openable containers use expected value when the calculator is ready', () => {
        expectedValueCalculator.isInitialized = true;
        dataManager.getItemDetails.mockReturnValue({ isOpenable: true });
        expectedValueCalculator.calculateExpectedValue.mockReturnValue({ expectedValue: 500 });

        expect(stats.getModelPrice('/items/chest')).toBe(500);
        expect(getItemPrices).not.toHaveBeenCalled();
    });

    test('everything else is the market ask, and no ask is null rather than zero', () => {
        dataManager.getItemDetails.mockReturnValue({});
        getItemPrices.mockReturnValue({ ask: 120, bid: 100 });
        expect(stats.getModelPrice('/items/log')).toBe(120);

        getItemPrices.mockReturnValue(null);
        expect(stats.getModelPrice('/items/unlisted')).toBeNull();
    });
});

describe('LootLogStats.calculateProfit container valuation', () => {
    let stats;
    const chestHrid = '/items/small_treasure_chest';
    const entry = { actionHrid: '/actions/foraging/asteroid_belt', actionCount: 1, drops: { [chestHrid]: 1 } };

    beforeEach(() => {
        vi.clearAllMocks();
        expectedValueCalculator.isInitialized = true;
        expectedValueCalculator.calculateExpectedValue.mockReturnValue({ expectedValue: 100 });
        dataManager.getActionDetails.mockReturnValue({ inputItems: null });
        dataManager.getItemDetails.mockImplementation((hrid) => ({ isOpenable: hrid === chestHrid }));
        getItemPrices.mockReturnValue({ ask: 100, bid: 80 });
        stats = new LootLogStats();
    });

    test('a chest with coin-only EV keeps face value while ordinary drops pay market tax', () => {
        const drops = { [chestHrid]: 1, '/items/milk': 2, '/items/coin': 50 };
        const profit = stats.calculateProfit({ ...entry, drops });

        // The game pays qty * floor(price * 0.96): milk at 80 nets 76 a unit, not 76.8
        expect(profit.askProfit).toBe(150 + 2 * 96);
        expect(profit.bidProfit).toBe(150 + 2 * 76);
        expect(stats.calculateTotalValue(drops)).toEqual({
            askTotal: 350,
            bidTotal: 310,
            minimum: false,
            minimumAsk: false,
            minimumBid: false,
            guess: false,
        });
    });

    test('a stack of a cheap drop is taxed a unit at a time: ten at 6 net 50, not 57.6', () => {
        getItemPrices.mockReturnValue({ ask: 6, bid: 6 });

        const profit = stats.calculateProfit({ ...entry, drops: { '/items/milk': 10 } });

        expect(profit.askProfit).toBe(50);
        expect(profit.bidProfit).toBe(50);
    });

    test('the revenue and input halves of each profit come back for a caller that mixes sides', () => {
        dataManager.getActionDetails.mockReturnValue({ inputItems: [{ itemHrid: '/items/egg', count: 2 }] });
        dataManager.getItemDetails.mockReturnValue({ isOpenable: false });
        getItemPrices.mockImplementation((hrid) =>
            hrid === '/items/egg' ? { ask: 10, bid: 7 } : { ask: 100, bid: 80 }
        );

        const profit = stats.calculateProfit({ ...entry, actionCount: 3, drops: { '/items/milk': 2 } });

        expect(profit).toMatchObject({ askRevenue: 192, bidRevenue: 152, askCost: 60, bidCost: 42 });
        expect(profit.askProfit).toBe(profit.askRevenue - profit.askCost);
        expect(profit.bidProfit).toBe(profit.bidRevenue - profit.bidCost);
    });

    test('a chest with mixed coin and taxed-item EV uses that net value once', () => {
        const netContents = 100 + 100 * (1 - MARKET_TAX);
        expectedValueCalculator.calculateExpectedValue.mockReturnValue({ expectedValue: netContents });

        expect(stats.calculateProfit(entry)).toMatchObject({ askProfit: netContents, bidProfit: netContents });
    });

    test.each(['not initialized', 'unavailable'])('market-priced chest fallback is taxed when EV is %s', (state) => {
        expectedValueCalculator.isInitialized = state !== 'not initialized';
        expectedValueCalculator.calculateExpectedValue.mockReturnValue(null);

        const profit = stats.calculateProfit(entry);
        expect(profit.askProfit).toBe(96);
        expect(profit.bidProfit).toBe(76);
    });
});

describe('LootLogStats non-market currency valuation', () => {
    let stats;
    const values = {
        '/items/cowbell': 90_000,
        '/items/chimerical_token': 1_500,
        '/items/labyrinth_token': 2_000,
        '/items/task_token': 30_000,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        expectedValueCalculator.isInitialized = false;
        // Side-aware like the real resolver: the bid column is 20% under the ask for these
        resolveCurrencyValue.mockImplementation((hrid, side) =>
            hrid in values ? values[hrid] * (side === 'bid' ? 0.8 : 1) : null
        );
        dataManager.getActionDetails.mockReturnValue({ inputItems: null });
        dataManager.getItemDetails.mockReturnValue({});
        // The market has no listing for any of these currencies
        getItemPrices.mockImplementation((hrid) => (values[hrid] ? null : { ask: 100, bid: 80 }));
        stats = new LootLogStats();
    });

    test('Total Value counts cowbells and tokens instead of valuing them at 0', () => {
        const drops = { '/items/cowbell': 2, '/items/chimerical_token': 10, '/items/labyrinth_token': 1 };
        const total = stats.calculateTotalValue(drops);
        expect(total.askTotal).toBeCloseTo(180_000 + 15_000 + 2_000, 6);
        expect(total.bidTotal).toBeCloseTo((180_000 + 15_000 + 2_000) * 0.8, 6);
    });

    test('Profit takes currency values as net, untaxed, while market drops still pay tax', () => {
        const entry = {
            actionHrid: '/actions/combat/fly',
            actionCount: 1,
            drops: { '/items/task_token': 2, '/items/milk': 1 },
        };
        const profit = stats.calculateProfit(entry);
        expect(profit.askProfit).toBe(60_000 + 96);
        expect(profit.bidProfit).toBe(48_000 + 76);
    });

    test('the model price and the item breakdown use the same value, each column on its own side', () => {
        expect(stats.getModelPrice('/items/cowbell')).toBe(90_000);
        expect(stats.resolveItemPricing('/items/chimerical_token')).toMatchObject({
            askPerItem: 1_500,
            bidPerItem: 1_200,
        });
        expect(stats.priceExpectedDrop('/items/labyrinth_token', 3)).toEqual({
            ask: 6_000,
            bid: 4_800,
            minimumAsk: false,
            minimumBid: false,
        });
    });
});

describe('LootLogStats.calculateInputCost', () => {
    let stats;

    beforeEach(() => {
        vi.clearAllMocks();
        stats = new LootLogStats();
        dataManager.getItemDetails.mockReturnValue({ name: 'Item' });
        getItemPrices.mockImplementation((hrid) => ({ '/items/basic_charm': { ask: 100, bid: 90 } })[hrid] || null);
    });

    test('an upgrade item that is also an input bills its upgrade unit on top of the inputs', () => {
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/basic_charm', count: 8 }],
            upgradeItemHrid: '/items/basic_charm',
        });

        const cost = stats.calculateInputCost('/actions/crafting/advanced_charm', 10);
        // 8 inputs + 1 upgrade per action, ten actions
        expect(cost.inputs).toEqual([
            expect.objectContaining({ hrid: '/items/basic_charm', count: 90, askTotal: 9000, bidTotal: 8100 }),
        ]);
        expect(cost.askCost).toBe(9000);
    });

    test('an artisan reduction applies to the inputs at its average, never to the upgrade item', () => {
        getItemPrices.mockImplementation(
            (hrid) =>
                ({ '/items/milk': { ask: 10, bid: 8 }, '/items/rainbow_sword': { ask: 1000, bid: 900 } })[hrid] || null
        );
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/milk', count: 4 }],
            upgradeItemHrid: '/items/rainbow_sword',
        });

        const cost = stats.calculateInputCost('/actions/crafting/holy_sword', 10, { artisanBonus: 0.1 });
        expect(cost.inputs[0].count).toBeCloseTo(36); // 4 × 0.9 × 10
        expect(cost.inputs[1].count).toBe(10);
        expect(cost.askCost).toBeCloseTo(360 + 10000);
    });
});

describe('LootLogStats.buildLuckReading', () => {
    let stats;

    beforeEach(() => {
        vi.clearAllMocks();
        expectedValueCalculator.isInitialized = false;
        stats = new LootLogStats();
    });

    test('no drops or no drop table (production, combat, alchemy) is no reading', () => {
        expect(stats.buildLuckReading(null)).toBeNull();
        expect(stats.buildLuckReading({ actionHrid: '/actions/cooking/donut', actionCount: 5 })).toBeNull();

        dataManager.getActionDetails.mockReturnValue({});
        expect(stats.buildLuckReading({ actionHrid: '/actions/cooking/donut', actionCount: 5, drops: {} })).toBeNull();
    });

    test('binds the entry to the model: session from the drop table, income from modelled drops only', () => {
        dataManager.getActionDetails.mockReturnValue({
            dropTable: [{ itemHrid: '/items/log', dropRate: 1, minCount: 1, maxCount: 1 }],
        });
        dataManager.getItemDetails.mockReturnValue({});
        getItemPrices.mockReturnValue({ ask: 40, bid: 30 });

        const reading = stats.buildLuckReading({
            actionHrid: '/actions/woodcutting/tree',
            actionCount: 10,
            // The essence is real loot but outside the modelled table, so it
            // must not count toward the income the distribution judges
            drops: { '/items/log': 9, '/items/essence': 2 },
        });

        expect(reading.session.actionCount).toBe(10);
        expect(reading.session.drops).toEqual([
            { itemHrid: '/items/log', minCount: 1, maxCount: 1, dropRate: 1, price: 40, quantity: 0, abundance: 0 },
        ]);
        expect(reading.income).toBe(9 * 40);
    });

    test('models the run at the gathering quantity the character gathers at', () => {
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/woodcutting',
            dropTable: [{ itemHrid: '/items/log', dropRate: 1, minCount: 1, maxCount: 1 }],
        });
        dataManager.getItemDetails.mockReturnValue({});
        getItemPrices.mockReturnValue({ ask: 40, bid: 30 });
        stats.gatheringQuantityFor = () => 0.3;

        // 1000 actions at +30% is 1300 logs on average: that run is typical, not a miracle
        const logData = { actionHrid: '/actions/woodcutting/tree', actionCount: 1000, drops: { '/items/log': 1300 } };
        const reading = stats.buildLuckReading(logData);

        expect(reading.session.drops[0].quantity).toBe(0.3);
        const percentile = stats.luckPercentileFor(reading, logData);
        expect(percentile).toBeGreaterThan(0.3);
        expect(percentile).toBeLessThan(0.7);
    });

    test('models Abundance in the expectation and leaves the recorded drops alone', () => {
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/woodcutting',
            dropTable: [{ itemHrid: '/items/log', dropRate: 1, minCount: 1, maxCount: 3 }],
        });
        dataManager.getItemDetails.mockReturnValue({});
        getItemPrices.mockReturnValue({ ask: 40, bid: 30 });
        stats.gatheringQuantityFor = () => 0.2;
        stats.abundanceFor = () => 0.04;

        // 2000 actions: 2 x 1.2 x 1.08 logs each on average; the recorded 5184 logs are counted as they are
        const logData = { actionHrid: '/actions/woodcutting/tree', actionCount: 2000, drops: { '/items/log': 5184 } };
        const reading = stats.buildLuckReading(logData);

        expect(reading.session.drops[0].abundance).toBe(0.04);
        expect(reading.abundance).toBe(0.04);
        expect(reading.income).toBe(5184 * 40);
        const percentile = stats.luckPercentileFor(reading, logData);
        expect(percentile).toBeGreaterThan(0.3);
        expect(percentile).toBeLessThan(0.7);

        // The same takings with no line worn read as a fluke: the line is the difference, in the model only
        stats.abundanceFor = () => 0;
        const bare = stats.buildLuckReading(logData);
        expect(bare.income).toBe(reading.income);
        expect(stats.luckPercentileFor(bare, logData)).toBeGreaterThan(0.95);
    });

    test('counts Processing output as the raw drops it was made from', () => {
        const milking = {
            type: '/action_types/milking',
            dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 1 }],
        };
        dataManager.getActionDetails.mockReturnValue(milking);
        dataManager.getInitClientData.mockReturnValue({
            actionDetailMap: {
                '/actions/milking/cow': milking,
                '/actions/cheesesmithing/cheese': {
                    type: '/action_types/cheesesmithing',
                    inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                },
            },
        });
        dataManager.getItemDetails.mockReturnValue({});
        getItemPrices.mockImplementation((hrid) =>
            hrid === '/items/milk' ? { ask: 10, bid: 8 } : { ask: 50, bid: 40 }
        );
        stats.gatheringQuantityFor = () => 0;

        const reading = stats.buildLuckReading({
            actionHrid: '/actions/milking/cow',
            actionCount: 100,
            drops: { '/items/milk': 60, '/items/cheese': 20 },
        });

        // 60 milk + 20 cheese made of 2 milk each = the 100 milk the run rolled
        expect(reading.income).toBe(100 * 10);
    });
});

describe('buildLootLogRows, the CSV export', () => {
    const resolve = {
        itemInfo: (hrid) => {
            if (hrid === '/items/coin') return { name: 'Coins', askPerItem: 1, bidPerItem: 1 };
            if (hrid === '/items/log') return { name: 'Log', askPerItem: 40, bidPerItem: 30 };
            // A +3 drop arrives under its own key, so the resolver can price it at that level
            if (hrid === '/items/rare_thing::3')
                return { name: 'rare_thing', askPerItem: 0, bidPerItem: 0, minimum: true };
            return { name: hrid.split('/').pop(), askPerItem: 0, bidPerItem: 0 };
        },
        actionName: (hrid) => (hrid === '/actions/woodcutting/tree' ? 'Tree' : 'Unknown'),
    };

    test('no sessions is no rows', () => {
        expect(buildLootLogRows([], resolve)).toEqual([]);
        expect(buildLootLogRows(null, resolve)).toEqual([]);
    });

    test('one row per item per session, ISO start, values at the resolved prices', () => {
        const entries = [
            {
                startTime: '2026-08-04T10:00:00Z',
                actionHrid: '/actions/woodcutting/tree',
                actionCount: 100,
                // An enhancement-levelled drop is priced at its own level (and flagged when nothing prices it there)
                drops: { '/items/log': 250, '/items/coin': 900, '/items/rare_thing::3': 1 },
            },
        ];

        expect(buildLootLogRows(entries, resolve)).toEqual([
            {
                sessionStart: '2026-08-04T10:00:00.000Z',
                action: 'Tree',
                actionHrid: '/actions/woodcutting/tree',
                item: 'Log',
                itemHrid: '/items/log',
                quantity: 250,
                askValue: 250 * 40,
                bidValue: 250 * 30,
                minimum: '',
                guess: '',
            },
            {
                sessionStart: '2026-08-04T10:00:00.000Z',
                action: 'Tree',
                actionHrid: '/actions/woodcutting/tree',
                item: 'Coins',
                itemHrid: '/items/coin',
                quantity: 900,
                askValue: 900,
                bidValue: 900,
                minimum: '',
                guess: '',
            },
            {
                sessionStart: '2026-08-04T10:00:00.000Z',
                action: 'Tree',
                actionHrid: '/actions/woodcutting/tree',
                item: 'rare_thing',
                itemHrid: '/items/rare_thing',
                quantity: 1,
                askValue: 0,
                bidValue: 0,
                minimum: 'yes',
                guess: '',
            },
        ]);
    });

    test('enhancing sessions are skipped, as the panel skips drawing them', () => {
        const entries = [
            { startTime: '2026-08-04T10:00:00Z', actionHrid: '/actions/enhancing/enhance', drops: { '/items/log': 5 } },
            { startTime: '2026-08-04T11:00:00Z', actionHrid: null, drops: null },
        ];

        expect(buildLootLogRows(entries, resolve)).toEqual([]);
    });

    test('every column names a field the rows carry', () => {
        const [row] = buildLootLogRows(
            [
                {
                    startTime: '2026-08-04T10:00:00Z',
                    actionHrid: '/actions/woodcutting/tree',
                    drops: { '/items/log': 1 },
                },
            ],
            resolve
        );
        for (const column of LOOT_LOG_CSV_COLUMNS) {
            expect(row).toHaveProperty(column.key);
        }
    });
});

describe('buildLootLogSummaryText, the copy-button text', () => {
    const resolve = {
        itemInfo: (hrid) => {
            if (hrid === '/items/coin') return { name: 'Coins', askPerItem: 1, bidPerItem: 1 };
            if (hrid === '/items/log') return { name: 'Log', askPerItem: 40, bidPerItem: 30 };
            return { name: hrid.split('/').pop(), askPerItem: 0, bidPerItem: 0 };
        },
        actionName: () => 'Tree',
    };

    test('an empty entry is an empty string, not a header with nothing under it', () => {
        expect(buildLootLogSummaryText(null, resolve)).toBe('');
    });

    test('names the action, the item lines, and the running total', () => {
        const text = buildLootLogSummaryText(
            {
                actionHrid: '/actions/woodcutting/tree',
                actionCount: 100,
                drops: { '/items/log': 10, '/items/coin': 50 },
            },
            resolve
        );

        expect(text).toContain('Tree × 100');
        expect(text).toContain('Log ×10');
        expect(text).toContain('Coins ×50');
        // Total: 10*40+50*1 ask = 450, 10*30+50*1 bid = 350
        expect(text).toContain('Total: 450/350');
    });

    test('a profit figure is appended when one was computed, and omitted when there was none', () => {
        const entry = { actionHrid: '/actions/woodcutting/tree', actionCount: 1, drops: { '/items/log': 1 } };

        const withProfit = buildLootLogSummaryText(entry, {
            ...resolve,
            profit: { askRevenue: 12, bidRevenue: -3, askCost: 0, bidCost: 0 },
        });
        expect(withProfit).toContain('Profit: 12/-3');

        const withoutProfit = buildLootLogSummaryText(entry, resolve);
        expect(withoutProfit).not.toContain('Profit:');
    });

    test('totals follow the number-format setting instead of always abbreviating', async () => {
        const { default: config } = await import('../../core/config.js');
        config.getSettingValue.mockImplementation((key, fallback) =>
            key === 'formatting_useKMBFormat' ? 'full' : fallback
        );
        try {
            const text = buildLootLogSummaryText(
                { actionHrid: '/actions/woodcutting/tree', actionCount: 1, drops: { '/items/log': 100000 } },
                resolve
            );
            expect(text).toContain('Total: 4,000,000/3,000,000');
            expect(text).not.toContain('4.0M');
        } finally {
            config.getSettingValue.mockReset();
        }
    });

    test('a session with no drops is still one line naming the action', () => {
        const text = buildLootLogSummaryText(
            { actionHrid: '/actions/woodcutting/tree', actionCount: 5, drops: {} },
            resolve
        );

        expect(text).toBe('Tree × 5\nTotal: 0/0 (ask/bid)');
    });
});

describe('buildLootLogChatLine, the chat-button text', () => {
    const resolve = {
        itemInfo: (hrid) => {
            if (hrid === '/items/coin') return { name: 'Coins', askPerItem: 1, bidPerItem: 1 };
            if (hrid === '/items/log') return { name: 'Log', askPerItem: 40, bidPerItem: 30 };
            if (hrid === '/items/branch') return { name: 'Branch', askPerItem: 5, bidPerItem: 4 };
            return { name: hrid.split('/').pop(), askPerItem: 0, bidPerItem: 0 };
        },
        actionName: () => 'Tree',
    };
    const entry = {
        actionHrid: '/actions/woodcutting/tree',
        actionCount: 100,
        drops: { '/items/coin': 50, '/items/log': 10, '/items/branch': 2, '/items/leaf': 7 },
    };

    test('one line: action, the most valuable drops, total, profit', () => {
        const line = buildLootLogChatLine(entry, {
            ...resolve,
            profit: { askRevenue: 12, bidRevenue: -3, askCost: 0, bidCost: 0 },
        });
        expect(line).toBe('Tree × 100 | 10 Log, 50 Coins, 2 Branch +1 more | total 460/358 | profit 12/-3');
        expect(line).not.toContain('\n');
    });

    test('luck joins when there is a verdict, and is left out when there is not', () => {
        expect(buildLootLogChatLine(entry, { ...resolve, luckPercentile: 0.42 })).toMatch(/ \| 42nd pct luck$/);
        expect(buildLootLogChatLine(entry, { ...resolve, luckPercentile: null })).not.toContain('luck');
    });

    test('no profit and no drops still reads as a line, never "null"', () => {
        const line = buildLootLogChatLine({ actionHrid: 'x', actionCount: 5, drops: {} }, resolve);
        expect(line).toBe('Tree × 5 | total 0/0');
    });

    test('an empty entry is an empty string', () => {
        expect(buildLootLogChatLine(null, resolve)).toBe('');
    });
});

describe('buildLootLogChatLine, the chat byte limit', () => {
    const resolve = {
        itemInfo: (hrid) => {
            if (hrid === '/items/coin') return { name: 'Coins', askPerItem: 1, bidPerItem: 1 };
            if (hrid === '/items/log') return { name: 'Log', askPerItem: 40, bidPerItem: 30 };
            if (hrid === '/items/branch') return { name: 'Branch', askPerItem: 5, bidPerItem: 4 };
            return { name: hrid.split('/').pop(), askPerItem: 0, bidPerItem: 0 };
        },
        actionName: () => 'Tree',
    };
    const entry = {
        actionHrid: '/actions/woodcutting/tree',
        actionCount: 100,
        drops: { '/items/coin': 50, '/items/log': 10, '/items/branch': 2, '/items/leaf': 7 },
    };

    test('under budget is untouched', () => {
        const line = buildLootLogChatLine(entry, resolve);
        expect(utf8Length(line)).toBeLessThanOrEqual(400);
        expect(line).not.toContain('…');
    });

    test('too many named drops to fit: the "+N more" count grows as fewer are named', () => {
        // Wide enough for the action, one drop, the total and "+N more" —
        // narrower than what three named drops would take
        const line = buildLootLogChatLine(entry, { ...resolve, maxBytes: 55 });
        expect(utf8Length(line)).toBeLessThanOrEqual(55);
        expect(line).toMatch(/\+\d+ more/);
        expect(line.startsWith('Tree × 100')).toBe(true);
    });

    test('no room to name any drop: "+N more" alone, not zero drops silently', () => {
        const line = buildLootLogChatLine(entry, { ...resolve, maxBytes: 30 });
        expect(utf8Length(line)).toBeLessThanOrEqual(30);
        expect(line).toContain('+4 more');
        expect(line).not.toMatch(/Log|Coins|Branch/);
    });

    test('a budget too tight even for the action name cuts on a byte boundary with an ellipsis', () => {
        const line = buildLootLogChatLine(entry, { ...resolve, maxBytes: 8 });
        expect(utf8Length(line)).toBeLessThanOrEqual(8);
        expect(line.endsWith('…')).toBe(true);
    });
});

describe('LootLogStats — the 💬 chat button on an entry', () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const entry = { actionHrid: '/actions/woodcutting/tree', actionCount: 100, drops: { '/items/log': 10 } };
    let stats;
    let secondDiv;

    beforeEach(() => {
        vi.clearAllMocks();
        document.body.innerHTML = '';
        stats = new LootLogStats();
        stats.calculateTotalValue = () => ({ askTotal: 400, bidTotal: 300 });
        stats.calculateProfit = () => ({ askRevenue: 12, bidRevenue: -3, askCost: 0, bidCost: 0, inputs: [] });
        stats.calculateExpectedRunValue = () => null;
        stats.buildItemBreakdown = () => document.createElement('div');
        stats.resolveItemPricing = () => ({ name: 'Log', askPerItem: 40, bidPerItem: 30 });
        stats.getActionName = () => 'Tree';
        secondDiv = document.createElement('div');
        document.body.appendChild(secondDiv);
        stats.injectTotalValue(secondDiv, entry);
    });

    const chatButton = () => secondDiv.querySelector('.mwi-loot-log-chat');

    test('sits right after the copy button', () => {
        expect(chatButton()).toBeTruthy();
        expect(chatButton().previousElementSibling.className).toBe('mwi-loot-log-copy');
    });

    test('fills the chat box with the one-line summary, unsent', async () => {
        const container = document.createElement('div');
        container.className = 'Chat_chatInputContainer__x';
        container.innerHTML = '<input />';
        document.body.appendChild(container);
        const input = container.querySelector('input');
        let sent = false;
        input.addEventListener('keydown', () => (sent = true));

        chatButton().click();
        await flush();

        expect(input.value).toBe('Tree × 100 | 10 Log | total 400/300 | profit 12/-3');
        expect(sent).toBe(false);
        expect(showToast).not.toHaveBeenCalled();
    });

    test('text already in the box is budgeted for before the line is built', async () => {
        // 370 bytes typed leaves 30: the builder names no drops and still has
        // to cut, which it marks with "…" — the fill's own cut never does
        const container = document.createElement('div');
        container.className = 'Chat_chatInputContainer__x';
        container.innerHTML = '<input />';
        document.body.appendChild(container);
        const input = container.querySelector('input');
        const typed = 'x'.repeat(370);
        input.value = typed;
        input.setSelectionRange(typed.length, typed.length);

        chatButton().click();
        await flush();

        expect(input.value.startsWith(typed)).toBe(true);
        expect(input.value.endsWith('…')).toBe(true);
        expect(new TextEncoder().encode(input.value).length).toBeLessThanOrEqual(400);
        expect(showToast).not.toHaveBeenCalled();
    });

    test('a second click inside the flash still restores the 💬 label', async () => {
        const container = document.createElement('div');
        container.className = 'Chat_chatInputContainer__x';
        container.innerHTML = '<input />';
        document.body.appendChild(container);

        vi.useFakeTimers();
        try {
            chatButton().click();
            await vi.advanceTimersByTimeAsync(100);
            chatButton().click();
            await vi.advanceTimersByTimeAsync(100);
            expect(chatButton().textContent).toBe('✓');

            await vi.advanceTimersByTimeAsync(1500);
            expect(chatButton().textContent).toBe('💬');
        } finally {
            vi.useRealTimers();
        }
    });

    test('with chat hidden, copies the line and says so', async () => {
        const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

        chatButton().click();
        await flush();

        expect(write).toHaveBeenCalledWith('Tree × 100 | 10 Log | total 400/300 | profit 12/-3');
        expect(showToast).toHaveBeenCalledWith('chat not visible — copied', expect.anything());
        write.mockRestore();
    });
});

describe('LootLogStats daily extrapolation', () => {
    let stats;

    beforeEach(() => {
        stats = new LootLogStats();
    });

    test('scales a run to 24 hours', () => {
        expect(stats.calculateDailyOutput(1000, 3600)).toBe(24000);
    });

    test('nothing to scale, or no time to scale it over, is 0', () => {
        expect(stats.calculateDailyOutput(0, 3600)).toBe(0);
        expect(stats.calculateDailyOutput(1000, 0)).toBe(0);
    });

    test('a run too short to be a rate is not treated as one', () => {
        // Three minutes multiplied by 480 is not a daily rate: one lucky rare in those
        // three minutes becomes half a billion a day, and the figure reads as a forecast
        expect(stats.isDailyRateMeaningful(180)).toBe(false);
        expect(stats.isDailyRateMeaningful(60)).toBe(false);
    });

    test('a long enough run does read as a rate', () => {
        expect(stats.isDailyRateMeaningful(600)).toBe(true);
        expect(stats.isDailyRateMeaningful(4 * 3600)).toBe(true);
    });

    test('a missing duration is not a rate either', () => {
        expect(stats.isDailyRateMeaningful(undefined)).toBe(false);
        expect(stats.isDailyRateMeaningful(null)).toBe(false);
    });
});

describe('LootLogStats.deleteHistoricalEntry', () => {
    let stats;

    beforeEach(() => {
        vi.clearAllMocks();
        lootLogHistory._charId.mockReturnValue('char-1');
        stats = new LootLogStats();
    });

    test('delegates to lootLogHistory.deleteEntry, which queues on the merge chain', async () => {
        // Deleting used to read and save directly here, off the chain
        // `mergeAndSave` uses to serialize against itself — a merge arriving
        // from a `loot_log_updated` message in flight at the same time could
        // have its stale read put the just-deleted entry straight back.
        // Delegating means the delete is subject to the same serialization.
        const stored = { characterActionId: 2, actionHrid: '/actions/milking/cow', startTime: '2026-08-01T10:00:00Z' };
        await expect(stats.deleteHistoricalEntry(stored)).resolves.toBeUndefined();

        expect(lootLogHistory.deleteEntry).toHaveBeenCalledWith(stored);
    });
});

describe('LootLogStats.renderHistoricalEntries pagination', () => {
    let stats;
    let container;

    /**
     * @param {number} count - How many historical entries to fabricate
     * @returns {Array<Object>} Entries `renderHistoricalEntries` can render
     */
    const makeEntries = (count) =>
        Array.from({ length: count }, (_, i) => ({
            characterActionId: i + 1,
            actionHrid: '/actions/foraging/dummy',
            startTime: new Date(2026, 0, 1, 0, i).toISOString(),
            endTime: new Date(2026, 0, 1, 0, i, 30).toISOString(),
            actionCount: 1,
            drops: {},
        }));

    beforeEach(() => {
        vi.clearAllMocks();
        document.body.innerHTML = '<div class="LootLogPanel_actionLoots__3oTid"></div>';
        container = document.querySelector('.LootLogPanel_actionLoots__3oTid');
        dataManager.getActionDetails.mockReturnValue(undefined);
        getItemPrices.mockReturnValue(undefined);
        stats = new LootLogStats();
        // Only ever rendered with history on; a render that finds it off is discarded
        stats.historyEnabled = true;
        stats.currentLootLogData = [];
    });

    test('a "Show more" expansion survives a rebuild triggered by a later loot_log_updated', async () => {
        // More than the default batch of 20, so "Show more" appears
        const entries = makeEntries(25);
        lootLogHistory.getHistoricalEntries.mockResolvedValue(entries);

        await stats.renderHistoricalEntries();
        expect(container.querySelectorAll('.mwi-loot-log-history-entry')).toHaveLength(20);

        // The user asks to see the rest
        container.querySelector('.mwi-loot-log-history-more').click();
        expect(container.querySelectorAll('.mwi-loot-log-history-entry')).toHaveLength(25);

        // A later `loot_log_updated` message tears the section down and rebuilds
        // it from scratch — this used to reset `historicalRendered` to 0 and
        // redraw only the first batch, collapsing the expansion the user just made
        await stats.renderHistoricalEntries();

        expect(container.querySelectorAll('.mwi-loot-log-history-entry')).toHaveLength(25);
    });

    test('a fully expanded list does not grow a dead "Show more (0 remaining)"', async () => {
        // The button's own click handler removes it once nothing is left, but
        // the rebuild's gate asks whether there are more entries than one
        // BATCH — not more than are currently rendered. So every rebuild after
        // a full expansion put the button back, reading "(0 remaining)", and
        // pressing it sliced an empty range and removed it again until the
        // next loot_log_updated brought it back.
        lootLogHistory.getHistoricalEntries.mockResolvedValue(makeEntries(25));

        await stats.renderHistoricalEntries();
        container.querySelector('.mwi-loot-log-history-more').click();
        expect(container.querySelector('.mwi-loot-log-history-more')).toBe(null);

        await stats.renderHistoricalEntries();

        expect(container.querySelector('.mwi-loot-log-history-more')).toBe(null);
    });
});

describe('the enhancing summary shows the profit per hour of the run', () => {
    const START = '2026-12-01T10:00:00.000Z';
    const HOURS = (h) => new Date(Date.parse(START) + h * 3600 * 1000).toISOString();
    const WIN = { '/items/sword::0': 5, '/items/sword::1': 1 };
    const LOSS = { '/items/sword::0': 5, '/items/sword::1': 3 };

    const render = (entry, { sellPrice = 1_000_000 } = {}) => {
        enhancing.calculateEnhancement = () => ({ attempts: 6, protectionCount: 0 });
        enhancing.protection.mockReturnValue({ price: 0 });
        enhancing.material.mockReturnValue(10);
        getItemPriceInfo.mockImplementation((hrid, opts) => ({
            price: sellPrice === null ? null : opts.enhancementLevel === 1 ? sellPrice : 100_000,
            estimated: false,
        }));
        dataManager.getInitClientData.mockReturnValue({
            itemDetailMap: {
                '/items/sword': { itemLevel: 10, enhancementCosts: [{ itemHrid: '/items/shard', count: 1 }] },
            },
        });
        try {
            const div = document.createElement('div');
            new LootLogStats().injectEnhancingSummary(div, { actionCount: 6, startTime: START, ...entry });
            return div.textContent;
        } finally {
            enhancing.calculateEnhancement = null;
            enhancing.material.mockReturnValue(0);
            getItemPriceInfo.mockImplementation(() => ({ price: null, source: null, estimated: false }));
        }
    };

    test('a profitable run shows a positive rate over its duration', () => {
        const text = render({ drops: WIN, endTime: HOURS(2) });
        expect(text).toMatch(/Profit \+/);
        expect(text).toMatch(/Rate: \+[\d.,]+[KMB]?\/h/);
        expect(text).toContain('(over 2h 00m 00s)');
    });

    test('the rate is the profit shown, divided by the hours', () => {
        const text = render({ drops: WIN, endTime: HOURS(1) });
        const profit = text.match(/Profit \+([\d.,]+[KMB]?)/)[1];
        const rate = text.match(/Rate: \+([\d.,]+[KMB]?)\/h/)[1];
        expect(rate).toBe(profit);
    });

    test('a losing run shows a negative rate', () => {
        const text = render({ drops: LOSS, endTime: HOURS(1) });
        expect(text).toMatch(/Profit −/);
        expect(text).toMatch(/Rate: −[\d.,]+\/h/);
    });

    test('no rate when the profit is not shown (no resale price)', () => {
        const text = render({ drops: WIN, endTime: HOURS(2) }, { sellPrice: null });
        expect(text).toContain('Profit: no +1 price');
        expect(text).not.toContain('Rate:');
    });

    test('no rate for a missing, zero or negative duration', () => {
        expect(render({ drops: WIN })).not.toContain('Rate:');
        expect(render({ drops: WIN, endTime: START })).not.toContain('Rate:');
        expect(render({ drops: WIN, endTime: HOURS(-1) })).not.toContain('Rate:');
        expect(render({ drops: WIN, startTime: undefined, endTime: HOURS(1) })).not.toContain('Rate:');
    });

    test('an ongoing entry takes its rate from the current endTime on each refresh', () => {
        expect(render({ drops: WIN, endTime: HOURS(1) })).toContain('(over 1h 00m 00s)');
        expect(render({ drops: WIN, endTime: HOURS(4) })).toContain('(over 4h 00m 00s)');
    });
});

describe('a chest holding a guessed price is a flagged minimum in every loot log figure', () => {
    const chest = '/items/guessed_chest';
    const entry = { actionHrid: '/actions/foraging/asteroid_belt', actionCount: 1, startTime: null, endTime: null };
    let stats;

    const chestEv = (overrides) => expectedValueCalculator.calculateExpectedValue.mockReturnValue(overrides);

    beforeEach(() => {
        vi.clearAllMocks();
        expectedValueCalculator.isInitialized = true;
        dataManager.getActionDetails.mockReturnValue({ inputItems: null });
        dataManager.getItemDetails.mockImplementation((hrid) => ({ name: 'Chest', isOpenable: hrid === chest }));
        // A market price for the chest itself: reaching it would be the bug
        getItemPrices.mockReturnValue({ ask: 9_999, bid: 9_000 });
        resolveCurrencyValue.mockReturnValue(null);
        isCurrencyValueGuessed.mockReturnValue(false);
        stats = new LootLogStats();
    });

    test('estimated contents: the chest counts its real-priced contents, times a stack of three, and flags it', () => {
        chestEv({ expectedValue: 500, estimatedCount: 2, isPartial: false });
        expectedValueCalculator.calculateFirmContainerValue.mockReturnValue(120);

        expect(stats.calculateTotalValue({ [chest]: 3, '/items/coin': 10 })).toEqual({
            askTotal: 370,
            bidTotal: 370,
            minimum: true,
            minimumAsk: true,
            minimumBid: true,
            guess: false,
        });
        const profit = stats.calculateProfit({ ...entry, drops: { [chest]: 3 } });
        // Net of tax already: 3 x 120, not taxed again
        expect(profit).toMatchObject({ askProfit: 360, bidProfit: 360, minimum: true });
        // A caller comparing with a forecast gets the full value the forecast used
        expect(stats.calculateProfit({ ...entry, drops: { [chest]: 3 } }, { fullChests: true })).toMatchObject({
            askProfit: 1500,
            bidProfit: 1500,
            minimum: false,
        });
    });

    test('every content estimated: a flagged 0, never an unflagged 0 and never the chest market price', () => {
        chestEv({ expectedValue: 800, estimatedCount: 3, isPartial: false });
        expectedValueCalculator.calculateFirmContainerValue.mockReturnValue(0);

        expect(stats.calculateTotalValue({ [chest]: 2 })).toMatchObject({ askTotal: 0, bidTotal: 0, minimum: true });
        expect(stats.calculateProfit({ ...entry, drops: { [chest]: 2 } })).toMatchObject({
            askProfit: 0,
            bidProfit: 0,
            minimum: true,
        });
        expect(stats.resolveItemPricing(chest)).toMatchObject({ askPerItem: 0, bidPerItem: 0, minimum: true });
        expect(stats.priceExpectedDrop(chest, 2)).toEqual({ ask: 0, bid: 0, minimumAsk: true, minimumBid: true });
        expect(stats.getModelPrice(chest)).toBe(0);
    });

    test('a firm value of null (no drop table) is still a flagged 0', () => {
        chestEv({ expectedValue: 800, estimatedCount: 1, isPartial: false });
        expectedValueCalculator.calculateFirmContainerValue.mockReturnValue(null);
        expect(stats.chestPricing(chest)).toEqual({ value: 0, minimum: true });
    });

    test('a chest with no estimate keeps its full expected value and is not flagged', () => {
        chestEv({ expectedValue: 500, estimatedCount: 0, isPartial: false });
        expect(stats.calculateTotalValue({ [chest]: 2 })).toMatchObject({ askTotal: 1000, minimum: false });
        expect(expectedValueCalculator.calculateFirmContainerValue).not.toHaveBeenCalled();
    });

    test('a chest with an unpriced content keeps its figure but is flagged a minimum', () => {
        chestEv({ expectedValue: 500, estimatedCount: 0, isPartial: true });
        expect(stats.calculateTotalValue({ [chest]: 1 })).toMatchObject({ askTotal: 500, minimum: true });
    });

    test('a chest nothing priced at all still reads its own market price', () => {
        chestEv({ expectedValue: 0, estimatedCount: 0, isPartial: true });
        expect(stats.calculateTotalValue({ [chest]: 1 })).toMatchObject({ askTotal: 9_999, bidTotal: 9_000 });
    });

    test('a guessed dungeon token is counted and marked, not left out', () => {
        resolveCurrencyValue.mockReturnValue(1_000);
        isCurrencyValueGuessed.mockReturnValue(true);
        expect(stats.calculateTotalValue({ '/items/chimerical_token': 5 })).toEqual({
            askTotal: 5_000,
            bidTotal: 5_000,
            minimum: false,
            minimumAsk: false,
            minimumBid: false,
            guess: true,
        });
        expect(stats.calculateProfit({ ...entry, drops: { '/items/chimerical_token': 5 } })).toMatchObject({
            askProfit: 5_000,
            guess: true,
        });
        expect(stats.resolveItemPricing('/items/chimerical_token')).toMatchObject({ guess: true, minimum: false });
    });

    test('the total, profit, daily figures and item row all carry the mark, with a tooltip', () => {
        chestEv({ expectedValue: 800, estimatedCount: 3, isPartial: false });
        expectedValueCalculator.calculateFirmContainerValue.mockReturnValue(0);
        const log = {
            ...entry,
            startTime: '2026-08-04T10:00:00.000Z',
            endTime: '2026-08-04T12:00:00.000Z',
            drops: { [chest]: 1 },
        };

        const parent = document.createElement('div');
        stats.injectTotalValue(parent, log);
        const header = parent.querySelector('.mwi-loot-log-value span');
        expect(header.textContent).toBe('▶ Total Value: ≥ 0/0');
        expect(header.title).toContain('A minimum');
        expect(parent.textContent).toContain('Profit: ≥ 0/0');

        const third = document.createElement('div');
        stats.injectTimeAndDailyOutput(third, log);
        expect(third.querySelector('.mwi-loot-log-day-value').textContent).toContain('Daily Output: ≥ 0/0');
        expect(third.querySelector('.mwi-loot-log-hour-profit').textContent).toContain('Hourly Profit: ≥ 0/0');

        const details = stats.buildItemBreakdown(log.drops);
        expect(details.textContent).toContain('≥ 0/0');
    });

    test('an unflagged all-zero entry still reads as no data', () => {
        dataManager.getItemDetails.mockReturnValue({ name: 'Rock' });
        getItemPrices.mockReturnValue(null);
        const parent = document.createElement('div');
        stats.injectTotalValue(parent, { ...entry, drops: { '/items/rock': 1 } });
        expect(parent.textContent).toContain('Total Value: —');
    });

    test('the copy text, chat line and CSV rows say so', () => {
        chestEv({ expectedValue: 800, estimatedCount: 3, isPartial: false });
        expectedValueCalculator.calculateFirmContainerValue.mockReturnValue(50);
        const itemInfo = (hrid) => stats.resolveItemPricing(hrid);
        const log = { ...entry, drops: { [chest]: 2 } };
        const profit = stats.calculateProfit(log);

        const text = buildLootLogSummaryText(log, { itemInfo, actionName: () => 'Forage', profit });
        expect(text).toContain('— ≥ 100/100');
        expect(text).toContain('Total: ≥ 100/100');
        expect(text).toContain('Profit: ≥ 100/100');

        const line = buildLootLogChatLine(log, { itemInfo, actionName: () => 'Forage', profit });
        expect(line).toContain('total ≥ 100/100');
        expect(line).toContain('profit ≥ 100/100');

        const rows = buildLootLogRows([{ ...log, startTime: '2026-08-04T10:00:00.000Z' }], {
            itemInfo,
            actionName: () => 'Forage',
        });
        expect(rows[0]).toMatchObject({ askValue: 100, minimum: 'yes' });
        expect(LOOT_LOG_CSV_COLUMNS.map((c) => c.key)).toEqual(expect.arrayContaining(['minimum', 'guess']));
    });

    test('the expected run value for a table holding such a chest is flagged too', () => {
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/foraging',
            dropTable: [{ itemHrid: chest, dropRate: 1, minCount: 1, maxCount: 1 }],
        });
        chestEv({ expectedValue: 800, estimatedCount: 1, isPartial: false });
        expectedValueCalculator.calculateFirmContainerValue.mockReturnValue(70);
        expect(stats.calculateExpectedRunValue('/actions/foraging/x', 2)).toMatchObject({
            askExpected: 140,
            minimum: true,
        });
    });
});

describe('LootLogStats marks a figure built over a missing price', () => {
    let stats;
    const chestHrid = '/items/small_treasure_chest';

    beforeEach(() => {
        vi.clearAllMocks();
        expectedValueCalculator.isInitialized = true;
        expectedValueCalculator.calculateExpectedValue.mockReturnValue(null);
        dataManager.getItemDetails.mockImplementation((hrid) => ({ name: 'Item', isOpenable: hrid === chestHrid }));
        dataManager.getActionDetails.mockReturnValue({ inputItems: [{ itemHrid: '/items/milk', count: 2 }] });
        stats = new LootLogStats();
    });

    test('a +N drop is priced at its own level, not at +0', () => {
        getItemPrices.mockImplementation((hrid, level) =>
            level === 12 ? { ask: 5000, bid: 4000 } : { ask: 100, bid: 80 }
        );
        const total = stats.calculateTotalValue({ '/items/sword::12': 2 });
        expect(total).toMatchObject({ askTotal: 10000, bidTotal: 8000, minimum: false });
        expect(getItemPrices).toHaveBeenCalledWith('/items/sword', 12);
        expect(stats.resolveItemPricing('/items/sword::12')).toMatchObject({ askPerItem: 5000, bidPerItem: 4000 });
    });

    test('a +N drop with no price at its level counts as nothing and marks the total a minimum', () => {
        getItemPrices.mockImplementation((hrid, level) => (level === 0 ? { ask: 100, bid: 80 } : null));
        expect(stats.calculateTotalValue({ '/items/sword::12': 1, '/items/milk': 1 })).toMatchObject({
            askTotal: 100,
            minimum: true,
        });
        expect(stats.resolveItemPricing('/items/sword::12')).toMatchObject({ askPerItem: 0, minimum: true });
        expect(
            stats.calculateProfit({ actionHrid: '/actions/x', actionCount: 1, drops: { '/items/sword::12': 1 } })
        ).toMatchObject({ minimum: true });
    });

    test('a chest with nothing priced in it and no price of its own is a minimum, not an exact 0', () => {
        getItemPrices.mockReturnValue(null);
        expect(stats.calculateTotalValue({ [chestHrid]: 3 })).toMatchObject({ askTotal: 0, minimum: true });
        expect(stats.resolveItemPricing(chestHrid)).toMatchObject({ askPerItem: 0, minimum: true });
    });

    test('an unpriced untradable item stays a plain zero', () => {
        getItemPrices.mockReturnValue(null);
        expect(stats.calculateTotalValue({ '/items/milk': 3 })).toMatchObject({ askTotal: 0, minimum: false });
        expect(stats.resolveItemPricing('/items/milk')).toMatchObject({ minimum: false });
    });

    test('an unpriced tradable item counts as zero and marks every figure holding it', () => {
        dataManager.getItemDetails.mockReturnValue({ name: 'Item', isTradable: true });
        getItemPrices.mockImplementation((hrid) => (hrid === '/items/rock' ? null : { ask: 10, bid: 8 }));
        const drops = { '/items/rock': 3, '/items/log': 2 };

        expect(stats.calculateTotalValue(drops)).toMatchObject({ askTotal: 20, bidTotal: 16, minimum: true });
        expect(stats.resolveItemPricing('/items/rock')).toMatchObject({ askPerItem: 0, minimum: true });
        expect(stats.calculateProfit({ actionHrid: '/actions/x', actionCount: 1, drops })).toMatchObject({
            minimum: true,
        });
        expect(stats.calculateTotalValue({ '/items/log': 2 }).minimum).toBe(false);
    });

    test('a book with one side quoted marks only the empty side', () => {
        dataManager.getItemDetails.mockReturnValue({ name: 'Item', isTradable: true });
        getItemPrices.mockReturnValue({ ask: 10, bid: null });
        expect(stats.calculateTotalValue({ '/items/rock': 2 })).toMatchObject({
            askTotal: 20,
            bidTotal: 0,
            minimum: true,
            minimumAsk: false,
            minimumBid: true,
        });
    });

    test('coins are never marked', () => {
        dataManager.getItemDetails.mockReturnValue({ name: 'Coin', isTradable: true });
        getItemPrices.mockReturnValue(null);
        expect(stats.calculateTotalValue({ '/items/coin': 5 }).minimum).toBe(false);
    });

    test('an expected run value over an unpriced tradable drop is a minimum, and not over an untradable one', () => {
        dataManager.getActionDetails.mockReturnValue({
            type: '/action_types/foraging',
            dropTable: [
                { itemHrid: '/items/log', dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: '/items/rock', dropRate: 1, minCount: 1, maxCount: 1 },
            ],
        });
        getItemPrices.mockImplementation((hrid) => (hrid === '/items/log' ? { ask: 10, bid: 8 } : null));
        dataManager.getItemDetails.mockReturnValue({ isTradable: true });
        expect(stats.calculateExpectedRunValue('/actions/foraging/x', 2)).toMatchObject({
            askExpected: 20,
            minimum: true,
        });
        dataManager.getItemDetails.mockReturnValue({});
        expect(stats.calculateExpectedRunValue('/actions/foraging/x', 2).minimum).toBe(false);
    });

    test('an input with no ask flags the ask side only, and no bid flags the bid side only', () => {
        getItemPrices.mockImplementation(() => ({ ask: 0, bid: 8 }));
        let cost = stats.calculateInputCost('/actions/x', 5);
        expect(cost).toMatchObject({ unpricedAsk: true, unpricedBid: false });
        getItemPrices.mockImplementation(() => ({ ask: 10, bid: 0 }));
        cost = stats.calculateInputCost('/actions/x', 5);
        expect(cost).toMatchObject({ unpricedAsk: false, unpricedBid: true });
        const profit = stats.calculateProfit({
            actionHrid: '/actions/x',
            actionCount: 5,
            drops: { '/items/coin': 10 },
        });
        expect(profit).toMatchObject({ unpricedAsk: false, unpricedBid: true });
    });

    test('a profit row marks only the side whose cost left an input out', () => {
        getItemPrices.mockImplementation(() => ({ ask: 10, bid: 0 }));
        const profit = stats.calculateProfit({
            actionHrid: '/actions/x',
            actionCount: 5,
            drops: { '/items/coin': 100 },
        });
        const text = buildLootLogSummaryText(
            { actionHrid: '/actions/x', actionCount: 5, drops: { '/items/coin': 100 } },
            { itemInfo: (hrid) => stats.resolveItemPricing(hrid), actionName: () => 'X', profit }
        );
        // The bid-priced input cost belongs to the patient (first) figure
        expect(text).toMatch(/Profit: ~[^/~\n]+\/[^~\n]+$/m);
    });

    test('fully priced inputs leave the profit unflagged', () => {
        getItemPrices.mockReturnValue({ ask: 10, bid: 8 });
        const profit = stats.calculateProfit({
            actionHrid: '/actions/x',
            actionCount: 5,
            drops: { '/items/coin': 10 },
        });
        expect(profit).toMatchObject({ unpricedAsk: false, unpricedBid: false });
    });
});

describe('the loot log prices the upgrade item at the level the run consumed', () => {
    const BOOTS = '/items/collectors_boots';
    const OUT = '/items/explorers_boots';
    const CHARM = '/items/basic_charm';
    const hash = (hrid, level) => `161296::/item_locations/inventory::${hrid}::${level}`;
    const books = {
        [`${BOOTS}:0`]: { ask: 100, bid: 90 },
        [`${BOOTS}:10`]: { ask: 1000, bid: 900 },
        [`${BOOTS}:5`]: { ask: 500, bid: null },
        [`${CHARM}:0`]: { ask: 10, bid: 8 },
        [`${CHARM}:2`]: { ask: 200, bid: 150 },
    };
    let stats;

    beforeEach(() => {
        vi.clearAllMocks();
        stats = new LootLogStats();
        dataManager.getItemDetails.mockImplementation((hrid) => ({
            name: hrid === BOOTS ? "Collector's Boots" : hrid,
            isTradable: true,
        }));
        dataManager.getActionDetails.mockImplementation((action) =>
            action.endsWith('charm')
                ? { inputItems: [{ itemHrid: CHARM, count: 8 }], upgradeItemHrid: CHARM }
                : { inputItems: [], upgradeItemHrid: BOOTS }
        );
        getItemPrices.mockImplementation((hrid, level = 0) => books[`${hrid}:${level}`] || null);
    });

    // [case, action, hash, count, input lines as [name, count, ask, bid], unpriced bid]
    test.each([
        ['+10 upgrade', 'boots', hash(BOOTS, 10), 1, [["Collector's Boots +10", 1, 1000, 900]], false],
        ['+0 upgrade', 'boots', hash(BOOTS, 0), 1, [["Collector's Boots", 1, 100, 90]], false],
        ['no hash', 'boots', '', 1, [["Collector's Boots", 1, 100, 90]], false],
        ['hash of another item', 'boots', hash(CHARM, 2), 1, [["Collector's Boots", 1, 100, 90]], false],
        ['+10, three crafts', 'boots', hash(BOOTS, 10), 3, [["Collector's Boots +10", 3, 3000, 2700]], false],
        ['one side unpriced', 'boots', hash(BOOTS, 5), 1, [["Collector's Boots +5", 1, 500, 0]], true],
        ['+0 upgrade that is also an input', 'charm', hash(CHARM, 0), 1, [[CHARM, 9, 90, 72]], false],
        [
            '+2 upgrade that is also an input',
            'charm',
            hash(CHARM, 2),
            1,
            [
                [CHARM, 8, 80, 64],
                [`${CHARM} +2`, 1, 200, 150],
            ],
            false,
        ],
    ])('%s', (_case, action, primaryItemHash, actionCount, lines, unpricedBid) => {
        const profit = stats.calculateProfit({
            actionHrid: `/actions/tailoring/${action}`,
            actionCount,
            primaryItemHash,
            secondaryItemHash: '',
            drops: { [`${OUT}::7`]: actionCount },
        });

        expect(profit.inputs.map((i) => [i.name, i.count, i.askTotal, i.bidTotal])).toEqual(lines);
        expect(profit.unpricedBid).toBe(unpricedBid);
    });

    test('Artisan savings leave the +10 upgrade item out', () => {
        stats.runningUsage = () => ({ fight: null, keys: null, teas: [], artisanBonus: 0.1 });
        const run = {
            actionHrid: '/actions/tailoring/boots',
            actionCount: 1,
            primaryItemHash: hash(BOOTS, 10),
            drops: { [`${OUT}::7`]: 1 },
        };

        expect(stats.takeRunningCosts(run, stats.calculateProfit(run)).askCost).toBe(1000);
    });
});
