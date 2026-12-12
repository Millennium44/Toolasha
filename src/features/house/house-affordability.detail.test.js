/** @vitest-environment happy-dom */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    combined: {},
    prices: {},
    details: {
        '/house_rooms/dojo': {
            name: 'Dojo',
            upgradeCostsMap: {
                1: [
                    { itemHrid: '/items/coin', count: 5000 },
                    { itemHrid: '/items/birch_lumber', count: 300 },
                    { itemHrid: '/items/mystery_goo', count: 7 },
                ],
            },
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { Z_FLOATING_PANEL: 1000, getSettingValue: (_key, fallback) => fallback, onSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ houseRoomDetailMap: game.details }),
        getCombinedData: () => game.combined,
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/house-cost-calculator.js', () => ({
    calculateHouseBuildCost: (_hrid, level) => 1000 * level,
}));
vi.mock('../../utils/overlay-rows.js', () => ({ registerRow: () => {} }));
vi.mock('../../utils/formatters.js', () => ({ formatLargeNumber: (n) => String(n) }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => game.prices[hrid] ?? 0,
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {} }));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (_k, _s, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_k, _s, fallback) => fallback,
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));

const { housesPanel } = await import('./house-affordability.js');

/** Draw the real panel render against a given inventory and read what the detail pane says */
function detailText(items) {
    game.combined = { characterHouseRoomMap: {}, characterItems: items };
    housesPanel.gridEl = document.createElement('div');
    housesPanel.detailEl = document.createElement('div');
    housesPanel.titleEl = document.createElement('span');
    housesPanel.selected = '/house_rooms/dojo';
    housesPanel._render();
    return housesPanel.detailEl.textContent;
}

beforeEach(() => {
    game.prices = { '/items/birch_lumber': 2 };
});
afterEach(() => {
    housesPanel.gridEl = housesPanel.detailEl = housesPanel.titleEl = null;
    housesPanel.selected = null;
});

describe('the Houses panel says what is still missing', () => {
    test('short on coins alone is not "every material is already in hand"', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 1200 },
            { itemHrid: '/items/birch_lumber', count: 300 },
            { itemHrid: '/items/mystery_goo', count: 7 },
        ]);
        expect(text).not.toContain('Every material is already in hand');
        expect(text).toContain('Short 3800 coins');
    });

    test('a missing material with no quote is named as unpriced, not counted as free', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: 300 },
        ]);
        expect(text).not.toContain('Every material is already in hand');
        expect(text).toContain('1 missing material has no price');
    });

    test('a priced shortfall is still totalled, with the unpriced one flagged beside it', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: 100 },
        ]);
        expect(text).toContain('Missing materials cost about 400 (+1 unpriced)');
    });

    test('everything held says so', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: 300 },
            { itemHrid: '/items/mystery_goo', count: 7 },
        ]);
        expect(text).toContain('Every material is already in hand');
    });
});
