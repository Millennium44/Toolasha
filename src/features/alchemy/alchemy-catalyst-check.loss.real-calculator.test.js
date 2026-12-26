/** @vitest-environment happy-dom */

/**
 * The loss message against the real calculator, with the personal-use sell-tax switch on: the panel's Profitability
 * line reads it, so a figure worked any other way would disagree with the screen.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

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
        getPrice: (hrid) => (book.prices[hrid] ? { ask: book.prices[hrid], bid: book.prices[hrid] } : null),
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

const { default: check } = await import('./alchemy-catalyst-check.js');
const { default: calculator } = await import('../market/alchemy-profit-calculator.js');
const { formatLargeNumber } = await import('../../utils/formatters.js');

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
    book.prices = { [SWORD]: 100_000, '/items/cheese': 300, '/items/alchemy_essence': 200 };
    document.body.innerHTML = `
        <div class="AlchemyPanel_tabsComponentContainer__x"><div role="tablist">
            <div role="tab" aria-selected="false">Coinify</div>
            <div role="tab" aria-selected="true">Decompose</div>
        </div></div>
        <div class="SkillActionDetail_alchemyComponent__x">
            <div class="SkillActionDetail_catalystItemInputContainer__x">
                <div class="ItemSelector_emptySlot__x"></div>
            </div>
            <div class="SkillActionDetail_itemRequirements__x">
                <div class="Item_itemContainer__x"><svg><use href="#cheese_sword"></use></svg></div>
            </div>
            <div class="SkillActionDetail_buttonsContainer__x"><button id="start">Start Now</button></div>
        </div>`;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
    });
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{ width: 100, height: 100 }]);
    check.initialize();
});

afterEach(() => {
    check.disable();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('the loss figure', () => {
    test("is the panel's own, personal-use sell-tax switch and all", () => {
        const args = [SWORD, 0, true, null, null, null, null];
        const panel = calculator.calculateDecomposeProfit(...args, { honorExcludeSellTax: true });
        const taxed = calculator.calculateDecomposeProfit(...args);
        expect(panel.profitPerHour).not.toBe(taxed.profitPerHour);

        document.getElementById('start').click();

        const coins = (value) => formatLargeNumber(Math.abs(Math.round(value)));
        expect(document.querySelector('.mwi-alchemy-catalyst-check').firstChild.textContent).toBe(
            `Decompose Cheese Sword loses ${coins(panel.profitPerHour)}/hr, ${coins(panel.profitPerAction)} per action.`
        );
    });

    test('a losing coinify with live prices says nothing about estimates: coins need no price', () => {
        const [decompose, coinify] = [...document.querySelectorAll('[role="tab"]')].reverse();
        decompose.setAttribute('aria-selected', 'false');
        coinify.setAttribute('aria-selected', 'true');

        document.getElementById('start').click();

        const node = document.querySelector('.mwi-alchemy-catalyst-check');
        const lines = [...node.children].filter((el) => !el.querySelector('button')).map((el) => el.textContent);
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatch(/^Coinify Cheese Sword loses /);
        expect(lines[1]).toBe('Press again within 15 s to go ahead.');
    });
});
