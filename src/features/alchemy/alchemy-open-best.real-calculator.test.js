/** The pick for an enhanced copy, worked by the real calculator at the copy's own level. */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ data: null, excludeSellTax: true }));
const book = vi.hoisted(() => ({ prices: {} }));

vi.mock('../../core/data-manager.js', () => {
    const impl = {
        characterData: {},
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] || null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 100, experience: 0 }],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getInventory: () => [],
        getHouseRooms: () => new Map(),
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'char-1',
        getCurrentCharacterGameMode: () => 'standard',
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
    };
    return { default: new Proxy(impl, { get: (target, key) => (key in target ? target[key] : () => undefined) }) };
});
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0) => {
            const price = book.prices[level ? `${hrid}+${level}` : hrid];
            return price ? { ask: price, bid: price } : null;
        },
        isLoaded: () => true,
        getDataAge: () => 0,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'alchemyLossCheck',
        getSettingValue: (key, fallback) => (key === 'profitCalc_excludeSellTax' ? game.excludeSellTax : fallback),
        getPricingModeDisplayLabel: (mode) => mode,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
        setSetting: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {}, register: () => () => {} },
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        isInitialized: true,
        initialize: async () => true,
        getCachedValue: () => 40000,
        calculateContainerValue: () => ({ expectedValue: 45000 }),
        containerMissingCounts: new Map(),
    },
}));

const { rankAlchemyActions } = await import('../../utils/transmute-queue-items.js');
const { default: calculator } = await import('../market/alchemy-profit-calculator.js');

const SWORD = '/items/cheese_sword';

beforeEach(() => {
    game.data = {
        actionDetailMap: {
            '/actions/alchemy/coinify': {
                hrid: '/actions/alchemy/coinify',
                type: '/action_types/alchemy',
                baseTimeCost: 20e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
            },
            '/actions/alchemy/decompose': {
                hrid: '/actions/alchemy/decompose',
                type: '/action_types/alchemy',
                baseTimeCost: 20e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
            },
        },
        itemDetailMap: {
            '/items/coin': { name: 'Coin' },
            '/items/alchemy_essence': { name: 'Alchemy Essence' },
            '/items/small_artisans_crate': { name: "Small Artisan's Crate", isOpenable: true },
            '/items/cheese': { name: 'Cheese', itemLevel: 1 },
            [SWORD]: {
                name: 'Cheese Sword',
                itemLevel: 10,
                sellPrice: 50,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    isCoinifiable: true,
                    decomposeItems: [{ itemHrid: '/items/cheese', count: 6 }],
                },
            },
        },
        enhancementLevelTotalBonusMultiplierTable: [0],
        levelExperienceTable: { 100: 0, 101: 100 },
    };
    game.data.enhancementLevelTotalBonusMultiplierTable = [0, 1, 2.1, 3.3];
    book.prices = {
        [SWORD]: 10,
        [`${SWORD}+3`]: 1_000_000,
        '/items/cheese': 300,
        '/items/alchemy_essence': 200,
        '/items/enhancing_essence': 100,
    };
});

describe('an enhanced copy', () => {
    test('is priced at its own level, not the plain one', () => {
        const plain = rankAlchemyActions(SWORD, ['coinify', 'decompose'], calculator);
        const enhanced = rankAlchemyActions(SWORD, ['coinify', 'decompose'], calculator, 3);

        expect(plain.perHour).toBeGreaterThan(0);
        expect(enhanced.perHour).toBeLessThan(0);
        expect(enhanced.settled).toBe(true);
    });

    test('with no listing at its level has no pick', () => {
        expect(rankAlchemyActions(SWORD, ['coinify', 'decompose'], calculator, 2)).toBeNull();
    });
});
