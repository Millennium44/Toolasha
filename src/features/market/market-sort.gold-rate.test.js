/** @vitest-environment happy-dom
 *
 * A gold rate changed while the marketplace sort is on: the retransmute mode's note and figures follow it.
 *
 * Nothing is fired by hand. The real setter changes the setting and the real dispatch calls the sort's listener, so a
 * listener that is missing, or hung on another setting, leaves the old badge on screen.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ transmutePerHour: 1_000_000 }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => fallback,
        getJSON: async (key, store, fallback) => fallback,
        tryGet: async () => ({ found: false, value: undefined }),
        set: async () => true,
        setJSON: async () => true,
        setMany: async () => true,
        isRestorePending: () => false,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getItemDetails: () => null,
        getCurrentCharacterId: () => 'char-1',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        // The filter row is on the page already, as it is when the marketplace is open
        onClass: (name, classPart, callback) => {
            const node = document.querySelector(`[class*="${classPart}"]`);
            if (node && name === 'market-sort-container') callback(node);
            return () => {};
        },
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { lastFetchTimestamp: 1000, on: () => {}, off: () => {} } }));
vi.mock('./profit-calculator.js', () => ({ default: { calculateProfit: async () => null } }));
vi.mock('../actions/gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        calculateCoinifyProfit: () => null,
        calculateDecomposeProfit: () => null,
        calculateTransmuteProfit: (itemHrid) => ({
            itemHrid,
            profitPerAction: 1,
            profitPerHour: game.transmutePerHour,
            winningCatalystHrid: null,
        }),
        calculateCandidateResults: () => [],
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const calculator = await import('./alchemy-profit-calculator.js');
    return { ...(await importOriginal()), alchemyProfitCalculator: () => calculator.default };
});
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
}));
// The figure is the plain one plus the gold rate, so a badge tells which rate it was worked out at
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        retransmuteClockPlan: (plain) => {
            const goldRate = original.retransmuteGoldRate();
            if (!(goldRate > 0)) return { status: 'noGoldRate' };
            return {
                status: 'ok',
                adjustedPerHour: 99_000_000,
                clockPerHour: plain.profitPerHour + goldRate,
                differs: true,
                partial: false,
                partialItems: [],
                policy: [{ itemHrid: '/items/other_book', action: 'retransmute' }],
                goldRate,
                converged: true,
                nodeCapHit: false,
            };
        },
        retransmuteValue: (plain) => {
            const goldRate = original.retransmuteGoldRate();
            if (!(goldRate > 0)) return { status: 'noGoldRate' };
            return {
                status: 'ok',
                adjustedPerHour: 99_000_000,
                clockPerHour: plain.profitPerHour + goldRate,
                differs: true,
                partial: false,
                partialItems: [],
                policy: [{ itemHrid: '/items/other_book', action: 'retransmute' }],
                goldRate,
                converged: true,
                nodeCapHit: false,
            };
        },
    };
});

const { default: config } = await import('../../core/config.js');
const { default: marketSort } = await import('./market-sort.js');

const GOLD_RATE = 'actionPanel_craftingPlanGoldPerHour';
const MODE = 'alchemyRetransmutePerHour';
const badge = () => document.querySelector('.toolasha-profit-indicator')?.textContent ?? null;
const option = () => [...marketSort.modeSelect.options].find((entry) => entry.value === MODE).textContent;

describe('a gold rate set through the settings', () => {
    beforeEach(() => {
        document.body.innerHTML = `<div><div class="MarketplacePanel_itemFilterContainer__x"></div></div>
            <div class="MarketplacePanel_marketItems__a"><div class="Item_itemContainer__b"><svg><use href="/s.svg#book"></use></svg></div></div>`;
        config.setSetting('marketSort', true);
        config.setSettingValue('marketSort_mode', MODE);
        config.setSettingValue(GOLD_RATE, 0);
        marketSort.initialize();
    });
    afterEach(() => {
        marketSort.disable();
        config.setSettingValue(GOLD_RATE, 0);
    });

    test('clears the note and the old figure, and the next sort uses it', async () => {
        expect(option()).toContain('(set your gold rate)');
        expect(marketSort.sortButton.title).toContain('no gold rate set');
        await marketSort.sortByProfitability();
        expect(badge()).toBe('+1.0M');

        config.setSettingValue(GOLD_RATE, 2_000_000);
        expect(option()).not.toContain('(set your gold rate)');
        expect(marketSort.sortButton.title).not.toContain('no gold rate set');
        expect(badge()).toBeNull();
        await marketSort.sortByProfitability();
        expect(badge()).toBe('+3.0M');
    });

    test('leaves another mode alone, yet never reuses the figure held from before', async () => {
        config.setSettingValue(GOLD_RATE, 2_000_000);
        await marketSort.sortByProfitability();
        expect(badge()).toBe('+3.0M');
        marketSort.handleModeChange('alchemyProfitPerHour');
        await marketSort.sortByProfitability();
        expect(badge()).toBe('+1.0M');

        config.setSettingValue(GOLD_RATE, 4_000_000);
        expect(badge()).toBe('+1.0M');

        marketSort.handleModeChange(MODE);
        await marketSort.sortByProfitability();
        expect(badge()).toBe('+5.0M');
    });

    test.each([
        ['profitCalc_liquidityCap', () => config.setSetting('profitCalc_liquidityCap', false)],
        ['profitCalc_liquidityShare', () => config.setSettingValue('profitCalc_liquidityShare', 50)],
        ['market_pooledHistory', () => config.setSetting('market_pooledHistory', true)],
    ])('a change to %s takes the drawn figures off', async (key, change) => {
        await marketSort.sortByProfitability();
        expect(badge()).not.toBeNull();
        change();
        expect(badge()).toBeNull();
    });

    test('does nothing once the sort is off', async () => {
        const changed = vi.spyOn(marketSort, 'handleGoldRateChange');
        marketSort.disable();
        config.setSettingValue(GOLD_RATE, 5_000_000);
        expect(changed).not.toHaveBeenCalled();
        changed.mockRestore();
    });
});
