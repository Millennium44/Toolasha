/** @vitest-environment happy-dom */

/**
 * The retransmute figure for a what-if setup, through the real transmute calculator: the later attempts run in the
 * gear, drinks and skills the plain result was worked out under, and no other call reads their terms.
 *
 * The tables: Alpha returns itself and drops Bravo, Charlie and a book with no order. Bravo (two copies an action)
 * and Charlie drop each other; Delta is what they are worth retransmuting for.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ data: null, level: 100, goldRate: 1000 }));
const book = vi.hoisted(() => ({ prices: {} }));

vi.mock('../core/data-manager.js', () => {
    const impl = {
        characterData: {},
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data.itemDetailMap[hrid] || null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: game.level, experience: 0 }],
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
vi.mock('../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid) => (book.prices[hrid] ? { ask: book.prices[hrid], bid: book.prices[hrid] } : null),
        isLoaded: () => true,
        getDataAge: () => 0,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'actionPanel_craftingPlanGoldPerHour' ? game.goldRate : false),
        getSettingValue: (_key, fallback) => fallback,
        getPricingModeDisplayLabel: (mode) => mode,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
        setSetting: () => {},
    },
}));
vi.mock('../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {}, register: () => () => {} },
}));
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../features/market/expected-value-calculator.js', () => ({
    default: {
        isInitialized: true,
        initialize: async () => true,
        getCachedValue: () => 0,
        calculateContainerValue: () => ({ expectedValue: 0 }),
        containerMissingCounts: new Map(),
    },
}));
vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    alchemyProfitCalculator: () => calculator,
}));

const { default: calculator } = await import('../features/market/alchemy-profit-calculator.js');
const { retransmuteValue, clearRetransmuteCaches } = await import('./retransmute-value.js');

const [ALPHA, BRAVO, CHARLIE, DELTA, BLANK] = ['alpha', 'bravo', 'charlie', 'delta', 'blank'].map(
    (name) => `/items/${name}`
);
const CATALYST = '/items/catalyst_of_transmutation';
const TEA = '/items/catalytic_tea';
const GLOVES = '/items/alchemists_gloves';

const drop = (itemHrid, dropRate) => ({ itemHrid, dropRate, minCount: 1, maxCount: 1 });
const bookOf = (itemLevel, bulkMultiplier, table) => ({
    name: 'Book',
    itemLevel,
    alchemyDetail: { bulkMultiplier, transmuteSuccessRate: 0.5, transmuteDropTable: table },
});

/** Faster gloves in the hand, no drinks */
const fastGear = () => ({
    equipment: new Map([['/item_locations/hands', { itemHrid: GLOVES, enhancementLevel: 0 }]]),
    drinks: [],
});
const lowLevel = () => ({
    equipment: new Map(),
    drinks: [],
    skills: [{ skillHrid: '/skills/alchemy', level: 30, experience: 0 }],
});

const plainOf = (context = null) => calculator.calculateTransmuteProfit(ALPHA, false, null, null, context);

beforeEach(() => {
    game.level = 100;
    game.goldRate = 1000;
    game.data = {
        actionDetailMap: {
            '/actions/alchemy/transmute': {
                hrid: '/actions/alchemy/transmute',
                type: '/action_types/alchemy',
                baseTimeCost: 20e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
            },
        },
        itemDetailMap: {
            '/items/coin': { name: 'Coin' },
            '/items/alchemy_essence': { name: 'Alchemy Essence' },
            [ALPHA]: bookOf(1, 1, [drop(ALPHA, 0.2), drop(BRAVO, 0.4), drop(CHARLIE, 0.3), drop(BLANK, 0.1)]),
            [BRAVO]: bookOf(60, 2, [drop(CHARLIE, 0.3), drop(DELTA, 0.7)]),
            [CHARLIE]: bookOf(60, 1, [drop(BRAVO, 0.3), drop(DELTA, 0.7)]),
            [DELTA]: { name: 'Delta' },
            [BLANK]: { name: 'Blank' },
            [CATALYST]: { name: 'Catalyst of Transmutation' },
            [TEA]: {
                name: 'Catalytic Tea',
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05 }] },
            },
            [GLOVES]: {
                name: 'Gloves',
                equipmentDetail: {
                    type: '/equipment_types/hands',
                    noncombatStats: { alchemySpeed: 0.5 },
                    noncombatEnhancementBonuses: {},
                },
            },
        },
        enhancementLevelTotalBonusMultiplierTable: [0],
        levelExperienceTable: { 100: 0, 101: 100 },
    };
    book.prices = { [ALPHA]: 5000, [BRAVO]: 100, [CHARLIE]: 100, [DELTA]: 100_000, [CATALYST]: 500, [TEA]: 100 };
    clearRetransmuteCaches();
});

const figures = (result) => ({
    adjustedPerHour: result.adjustedPerHour,
    extraHours: result.extraHours,
    extraAttempts: result.extraAttempts,
});

describe('a what-if setup', () => {
    test('runs the later attempts in its own gear', () => {
        const plain = plainOf(fastGear());
        const worn = retransmuteValue(plain);
        const whatIf = retransmuteValue(plain, {}, { actionContext: fastGear() });
        expect(whatIf.actionContextApplied).toBe(true);
        expect(worn.extraHours).toBeGreaterThan(0);
        expect(whatIf.extraHours).toBeCloseTo(worn.extraHours / 1.5, 9);
    });

    test("runs them at its own skills' alchemy level", () => {
        const plain = plainOf();
        const live = retransmuteValue(plain);
        const low = retransmuteValue(plain, {}, { actionContext: lowLevel() });
        const chanceOf = (result, hrid) => result.extraAttempts.find((entry) => entry.itemHrid === hrid).successRate;
        expect(chanceOf(low, BRAVO)).toBeLessThan(chanceOf(live, BRAVO));
    });

    test.each([
        ['gear, level, worn', ['gear', 'level', 'worn']],
        ['level, gear, worn', ['level', 'gear', 'worn']],
        ['worn, gear, level', ['worn', 'gear', 'level']],
        ['gear, worn, level', ['gear', 'worn', 'level']],
        ['level, worn, gear', ['level', 'worn', 'gear']],
        ['worn, level, gear', ['worn', 'level', 'gear']],
    ])('no call reads the terms of another: %s', (_name, order) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const plain = plainOf();
        const contexts = { gear: fastGear(), level: lowLevel(), worn: null };
        const call = (name) => figures(retransmuteValue(plain, {}, { actionContext: contexts[name] }));
        const alone = {};
        for (const name of order) {
            clearRetransmuteCaches();
            alone[name] = call(name);
        }
        clearRetransmuteCaches();
        for (const name of order) expect(call(name)).toEqual(alone[name]);
        for (const name of order) expect(call(name)).toEqual(alone[name]);
        expect(alone.gear).not.toEqual(alone.worn);
        expect(alone.level).not.toEqual(alone.worn);
        vi.useRealTimers();
    });

    test('a fixed tea selection with no tea in it still has terms', () => {
        const context = { equipment: new Map(), drinks: [], fixedTeaSelection: true };
        const result = retransmuteValue(plainOf(context), {}, { actionContext: context });
        expect(result.partialItems).toEqual([BLANK]);
        expect(result.extraAttempts.map((entry) => entry.itemHrid).sort()).toEqual([ALPHA, BRAVO, CHARLIE]);
    });

    test('a fixed tea selection keeps its tea', () => {
        const context = { equipment: new Map(), drinks: [{ itemHrid: TEA }], fixedTeaSelection: true };
        const terms = calculator.calculateTransmuteAttemptTerms(BRAVO, {
            catalystHrid: CATALYST,
            usesTea: false,
            actionContext: context,
        });
        expect(terms.teaCostPerAttempt).toBeGreaterThan(0);
    });
});

describe('the extra attempts, with catalysts', () => {
    test("sum to the extra hours at each book's own pace", () => {
        const context = fastGear();
        const result = retransmuteValue(
            plainOf(context),
            { catalystChoice: 'typeSpecific' },
            { actionContext: context, goldRate: 2000 }
        );
        expect(result.extraCatalysts.map((entry) => entry.itemHrid)).toEqual([CATALYST]);
        const setup = { catalystChoice: 'typeSpecific', actionContext: context };
        let hours = 0;
        let catalysts = 0;
        for (const entry of result.extraAttempts) {
            const terms = calculator.calculateTransmuteAttemptTerms(entry.itemHrid, setup);
            expect(entry.successRate).toBe(terms.successRate);
            hours += entry.attemptsPerHour / terms.actionsPerHour;
            catalysts += entry.attemptsPerHour * terms.catalystUnitsPerAttempt;
        }
        expect(hours).toBeCloseTo(result.extraHours, 9);
        expect(catalysts).toBeCloseTo(result.extraCatalysts[0].units, 6);
    });
});
