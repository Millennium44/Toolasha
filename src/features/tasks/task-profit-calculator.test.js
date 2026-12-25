/**
 * Tests for the Task Profit Calculator
 *
 * The game is mocked, not the calculator: each test decides what the Task Shop
 * sells, what the market pays, and what the action underneath the task earns.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';

const game = vi.hoisted(() => ({
    initClientData: null,
    taskSpeedBonus: 0,
    skills: [],
    actionDetails: {},
}));

const market = vi.hoisted(() => ({
    mode: 'conservative',
    prices: {},
    expectedValues: {},
    evInitialized: true,
}));

const actions = vi.hoisted(() => ({
    gathering: null,
    production: null,
    cachedStats: {},
}));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedexpectedValueCalculator = await import('../market/expected-value-calculator.js');
    return {
        ...original,
        expectedValueCalculator: () => original.expectedValueCalculator() || mockedexpectedValueCalculator.default,
    };
});

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getTaskSpeedBonus: () => game.taskSpeedBonus,
        getActionDetails: (hrid) => game.actionDetails?.[hrid] ?? null,
        getSkills: () => game.skills,
        getCurrentActions: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => game.drinks ?? [],
        getInventory: () => (game.drinks ?? []).map((d) => ({ itemHrid: d.itemHrid, count: 5 })),
    },
}));

vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        get isInitialized() {
            return market.evInitialized;
        },
        calculateExpectedValue: (hrid) => {
            const entry = market.expectedValues[hrid];
            if (entry === undefined) return null;
            // A test that cares about isPartial/missingCount passes the whole object;
            // everything else passes a plain number, wrapped here as before
            return typeof entry === 'object' ? entry : { expectedValue: entry };
        },
    },
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // A number is the one price both sides answer; `{ ask, bid }` is read by the profit Sell side of `market.mode`
    getItemPrice: (hrid, { context, side } = {}) => {
        const entry = market.prices[hrid];
        if (entry !== null && typeof entry === 'object') {
            const basis = ['conservative', 'patientBuy'].includes(market.mode) ? 'bid' : 'ask';
            return context === 'profit' && side === 'sell' ? (entry[basis] ?? 0) : 0;
        }
        return entry ?? 0;
    },
    getItemPrices: () => null,
}));

vi.mock('../actions/gathering-profit.js', () => ({
    calculateGatheringProfit: async () => actions.gathering,
}));

vi.mock('../actions/production-profit.js', () => ({
    calculateProductionProfit: async () => actions.production,
}));

vi.mock('../actions/action-panel-sort.js', () => ({
    default: {
        get cachedStats() {
            return actions.cachedStats;
        },
    },
}));

const {
    calculateTaskTokenValue,
    calculateTaskRewardValue,
    calculateTaskProfit,
    getCowbellValue,
    getBestAlternativeProfitPerHour,
    findBestTaskShopValue,
    formatTokenFigure,
    valueTaskRewards,
} = await import('./task-profit-calculator.js');

const TOKEN = '/items/task_token';

/** A Task Shop with two lines, the second a better deal per token */
function shopWithTwoLines() {
    return {
        initClientData: {
            taskShopItemDetailMap: {
                a: { itemHrid: '/items/large_treasure_chest', cost: { itemHrid: TOKEN, count: 30 } },
                b: { itemHrid: '/items/task_crystal', cost: { itemHrid: TOKEN, count: 10 } },
            },
            itemDetailMap: {
                '/items/large_treasure_chest': { isOpenable: true },
                '/items/task_crystal': {},
            },
            actionDetailMap: {
                '/actions/milking/cow': { name: 'Cow', type: '/action_types/milking' },
            },
        },
    };
}

beforeEach(() => {
    game.initClientData = shopWithTwoLines().initClientData;
    game.taskSpeedBonus = 0;
    game.skills = [];
    game.actionDetails = {};
    market.evInitialized = true;
    market.mode = 'conservative';
    market.prices = { '/items/task_crystal': 5000, '/items/bag_of_10_cowbells': 2000000 };
    market.expectedValues = { '/items/large_treasure_chest': 60000, '/items/purples_gift': 500000 };
    actions.gathering = null;
    actions.production = null;
    actions.cachedStats = {};
});

describe('task shop token valuation', () => {
    test('reads the shop map and picks the best coins-per-token line', () => {
        // chest: 60000 / 30 = 2000 (an expected value, already net of tax);
        // crystal: 5000 post-tax / 10 = 475
        const best = findBestTaskShopValue();
        expect(best.itemHrid).toBe('/items/large_treasure_chest');
        expect(best.perToken).toBe(2000);
        expect(calculateTaskTokenValue().tokenValue).toBe(2000);
    });

    test('a market-priced shop line is valued after tax, like every other sell side', () => {
        // A token is worth what the shop line would actually fetch, and selling it pays the
        // marketplace cut. Quoting it gross while the action profit it is weighed against is
        // net made every task look better than it was.
        market.prices['/items/task_crystal'] = 90000; // 90000 × (1 − tax) / 10 tokens
        expect(calculateTaskTokenValue().tokenValue).toBe(calculatePriceAfterTax(90000) / 10);
    });

    test('reports an error when the shop map is unavailable', () => {
        game.initClientData = {};
        expect(calculateTaskTokenValue().error).toBe('Task Shop data unavailable');
    });

    test('ignores lines that are not bought with task tokens', () => {
        game.initClientData.taskShopItemDetailMap.c = {
            itemHrid: '/items/task_crystal',
            cost: { itemHrid: '/items/coin', count: 1 },
        };
        expect(findBestTaskShopValue().itemHrid).toBe('/items/large_treasure_chest');
    });

    test('reads the costs-array shape too, and counts what a purchase hands over', () => {
        game.initClientData.taskShopItemDetailMap = {
            bulk: {
                itemHrid: '/items/task_crystal',
                costs: [{ itemHrid: TOKEN, count: 10 }],
                outputCount: 5, // 5 × 5000 post-tax for 10 tokens
            },
        };
        expect(findBestTaskShopValue().perToken).toBe((calculatePriceAfterTax(5000) * 5) / 10);
    });
});

describe("Purple's Gift accrual", () => {
    test('credits one Task Point per task token rewarded', () => {
        const giftPerTaskPoint = 500000 / 50;
        const oneToken = calculateTaskRewardValue(0, 1);
        const fiveTokens = calculateTaskRewardValue(0, 5);

        expect(oneToken.purpleGift).toBe(giftPerTaskPoint);
        expect(fiveTokens.purpleGift).toBe(5 * giftPerTaskPoint);
        expect(calculateTaskRewardValue(0, 0).purpleGift).toBe(0);
        expect(fiveTokens.taskTokens).toBe(5 * oneToken.taskTokens);
    });

    test('credits gifts from the total task tokens on a board', () => {
        const board = calculateTaskRewardValue(0, 12);
        expect(board.purpleGift).toBe(12 * (500000 / 50));
    });

    test('the valuation hands the two rates back apart, so neither can stand in for the other', () => {
        const valuation = calculateTaskTokenValue();
        expect(valuation.tokenValue).toBe(2000);
        expect(valuation.giftPerTaskPoint).toBe(500000 / 50);
    });

    test('a gift with unpriced contents is flagged partial, not silently priced clean', () => {
        market.expectedValues['/items/purples_gift'] = { expectedValue: 400000, missingCount: 2, isPartial: true };

        const valuation = calculateTaskTokenValue();

        expect(valuation.giftPerTaskPoint).toBe(400000 / 50);
        expect(valuation.giftIsPartial).toBe(true);
        expect(valuation.giftPartialDrops).toBe(2);
        // A partial gift must not also flip the unrelated shop-line flag
        expect(valuation.isPartial).toBe(false);
    });

    test('contents priced only by the value map are carried from the chest and the gift separately', () => {
        market.expectedValues['/items/large_treasure_chest'] = {
            expectedValue: 60000,
            missingCount: 0,
            estimatedCount: 2,
        };
        expect(calculateTaskTokenValue()).toMatchObject({
            isEstimated: true,
            giftIsEstimated: false,
            isPartial: false,
        });
        expect(calculateTaskRewardValue(5, 3)).toMatchObject({
            isEstimated: true,
            tokenRewardIsEstimated: true,
            giftRewardIsEstimated: false,
            isPartial: false,
        });

        market.expectedValues['/items/large_treasure_chest'] = 60000;
        market.expectedValues['/items/purples_gift'] = { expectedValue: 400000, missingCount: 0, estimatedCount: 1 };
        expect(calculateTaskTokenValue()).toMatchObject({ isEstimated: false, giftIsEstimated: true });
        expect(calculateTaskRewardValue(5, 3)).toMatchObject({ isEstimated: true, giftRewardIsEstimated: true });
        // No tokens: neither figure enters the reward, so nothing in it is an estimate
        expect(calculateTaskRewardValue(5, 0)).toMatchObject({ isEstimated: false, giftRewardIsEstimated: false });
    });

    test('a gift with no expected value at all is unknown, not free', () => {
        delete market.expectedValues['/items/purples_gift'];

        const valuation = calculateTaskTokenValue();

        // Nothing to price it with, so it contributes nothing to the sum...
        expect(valuation.giftPerTaskPoint).toBe(0);
        // ...but the sum is marked a floor rather than presented as exact
        expect(valuation.giftIsPartial).toBe(true);
        expect(valuation.giftPartialDrops).toBeGreaterThan(0);
    });

    test('a fully priced gift is not flagged partial', () => {
        const valuation = calculateTaskTokenValue();
        expect(valuation.giftIsPartial).toBe(false);
        expect(valuation.giftPartialDrops).toBe(0);
    });
});

describe('pricing coins, tokens and task points together', () => {
    test('tokens and Task Points scale with the tokens rewarded', () => {
        const valuation = calculateTaskTokenValue();

        // 8 task tokens each grant one Task Point, regardless of task grouping
        expect(valueTaskRewards(valuation, { coins: 5000, tokens: 8 })).toBe(5000 + 8 * 2000 + 8 * 10000);
    });

    test('a task paying many tokens is credited one Task Point per token', () => {
        const valuation = calculateTaskTokenValue();
        expect(valueTaskRewards(valuation, { tokens: 10 })).toBe(10 * 2000 + 10 * 10000);
    });

    test('an unpriced token gives null, never a zero', () => {
        game.initClientData = {};
        expect(valueTaskRewards(calculateTaskTokenValue(), { tokens: 10 })).toBe(null);
        expect(valueTaskRewards(null, { tokens: 10 })).toBe(null);
    });

    test('counts left out default to nothing', () => {
        expect(valueTaskRewards(calculateTaskTokenValue(), {})).toBe(0);
    });
});

describe('cowbell valuation', () => {
    test('prices a cowbell as a tenth of a bag, net of the bag tax', () => {
        // A bag of 2.0M, 18% bag tax, a tenth per cowbell
        expect(getCowbellValue()).toBeCloseTo(164000, 6);
    });

    test('follows the Sell side of the profit pricing mode', () => {
        market.prices['/items/bag_of_10_cowbells'] = { ask: 2_500_000, bid: 2_000_000 };

        market.mode = 'conservative';
        const instant = getCowbellValue();
        market.mode = 'optimistic';
        const patient = getCowbellValue();

        expect(instant).toBeCloseTo((2_000_000 * 0.82) / 10, 6);
        expect(patient).toBeCloseTo((2_500_000 * 0.82) / 10, 6);
    });

    test('a bag with a price on neither side falls back to the vendor value, not zero', () => {
        market.prices['/items/bag_of_10_cowbells'] = { ask: 0, bid: 0 };
        expect(getCowbellValue()).toBe(100000);
    });

    test('falls back to vendor value with no bag price', () => {
        market.prices['/items/bag_of_10_cowbells'] = 0;
        expect(getCowbellValue()).toBe(100000);
    });
});

describe('best alternative profit per hour', () => {
    test('returns the best cached figure, excluding the task itself', () => {
        actions.cachedStats = {
            '/actions/milking/cow': { profitPerHour: 999999 },
            '/actions/foraging/egg': { profitPerHour: 1000 },
            '/actions/woodcutting/tree': { profitPerHour: 4000 },
        };
        expect(getBestAlternativeProfitPerHour('/actions/milking/cow')).toBe(4000);
    });

    test('returns null when nothing has been priced', () => {
        expect(getBestAlternativeProfitPerHour('/actions/milking/cow')).toBe(null);
    });

    test('an action above the character level is not an alternative', () => {
        game.skills = [{ skillHrid: '/skills/woodcutting', level: 40 }];
        game.actionDetails = {
            '/actions/woodcutting/redwood_tree': {
                type: '/action_types/woodcutting',
                levelRequirement: { skillHrid: '/skills/woodcutting', level: 70 },
            },
            '/actions/woodcutting/tree': {
                type: '/action_types/woodcutting',
                levelRequirement: { skillHrid: '/skills/woodcutting', level: 1 },
            },
        };
        actions.cachedStats = {
            '/actions/woodcutting/redwood_tree': { profitPerHour: 90000 },
            '/actions/woodcutting/tree': { profitPerHour: 4000 },
        };
        expect(getBestAlternativeProfitPerHour('/actions/milking/cow')).toBe(4000);
    });

    test('an action the active skill tea makes startable is an alternative', () => {
        game.initClientData = {
            ...game.initClientData,
            itemDetailMap: {
                '/items/ultra_woodcutting_tea': {
                    consumableDetail: {
                        buffs: [{ typeHrid: '/buff_types/woodcutting_level', ratioBoost: 0, flatBoost: 8 }],
                    },
                },
            },
        };
        game.skills = [{ skillHrid: '/skills/woodcutting', level: 65 }];
        game.actionDetails = {
            '/actions/woodcutting/redwood_tree': {
                type: '/action_types/woodcutting',
                levelRequirement: { skillHrid: '/skills/woodcutting', level: 70 },
            },
        };
        actions.cachedStats = { '/actions/woodcutting/redwood_tree': { profitPerHour: 90000 } };

        game.drinks = [];
        expect(getBestAlternativeProfitPerHour('/actions/milking/cow')).toBeNull();
        game.drinks = [{ itemHrid: '/items/ultra_woodcutting_tea' }];
        expect(getBestAlternativeProfitPerHour('/actions/milking/cow')).toBe(90000);
        game.drinks = [];
    });
});

/** A gathering action worth 100 coins an action at 100 actions/hr */
function gatheringAction({ drinkCostPerHour = 0 } = {}) {
    return {
        actionsPerHour: 100,
        baseOutputs: [{ revenuePerAction: 100 }],
        bonusRevenue: { bonusDrops: [] },
        processingRevenueBonusPerAction: 0,
        gourmetRevenueBonusPerAction: 0,
        drinkCostPerHour,
        efficiencyMultiplier: 1,
        hasMissingPrices: false,
    };
}

const milkingTask = (quantity, currentProgress) => ({
    description: 'Milking - Cow',
    coinReward: 0,
    taskTokenReward: 0,
    quantity,
    currentProgress,
});

describe('task profit scales to what is left to do', () => {
    test('a half-done task is worth half as much as an untouched one', async () => {
        actions.gathering = gatheringAction();
        market.expectedValues['/items/purples_gift'] = 0;

        const fresh = await calculateTaskProfit(milkingTask(100, 0));
        const halfDone = await calculateTaskProfit(milkingTask(100, 50));

        expect(halfDone.action.totalValue).toBeCloseTo(fresh.action.totalValue / 2, 6);
        // …while the figure the per-hour rating divides stays whole-task
        expect(halfDone.fullTotalProfit).toBeCloseTo(fresh.totalProfit, 6);
    });

    test('a finished task is worth nothing further', async () => {
        actions.gathering = gatheringAction();
        market.expectedValues['/items/purples_gift'] = 0;

        const done = await calculateTaskProfit(milkingTask(100, 100));
        expect(done.action.totalValue).toBe(0);
    });

    test('an unpriced task reward cannot produce an exact total profit', async () => {
        actions.gathering = gatheringAction();
        market.expectedValues['/items/purples_gift'] = 0;
        game.initClientData.taskShopItemDetailMap = {};

        const result = await calculateTaskProfit({ ...milkingTask(100, 0), taskTokenReward: 5, coinReward: 1000 });

        expect(result.rewards.error).toBe('Task Shop data unavailable');
        expect(result.hasMissingPrices).toBe(true);
        expect(result.totalProfit).toBe(null);
    });

    test('a partially priced task reward marks the task total as a floor', async () => {
        actions.gathering = gatheringAction();
        market.expectedValues['/items/large_treasure_chest'] = {
            expectedValue: 60000,
            missingCount: 2,
            isPartial: true,
        };
        market.expectedValues['/items/purples_gift'] = 500000;

        const result = await calculateTaskProfit({ ...milkingTask(100, 0), taskTokenReward: 2 });

        expect(result.hasMissingPrices).toBe(false);
        expect(result.isPartial).toBe(true);
        expect(result.rewards.tokenRewardIsPartial).toBe(true);
        expect(result.rewards.giftRewardIsPartial).toBe(false);
        expect(result.totalProfit).toBeGreaterThan(0);
    });
});

describe('task speed bonus reaches consumable costs', () => {
    test('a faster task burns fewer hours of drinks', async () => {
        actions.gathering = gatheringAction({ drinkCostPerHour: 10000 });
        market.expectedValues['/items/purples_gift'] = 0;

        game.taskSpeedBonus = 0;
        const slow = await calculateTaskProfit(milkingTask(100, 0));

        game.taskSpeedBonus = 100; // twice as fast
        const fast = await calculateTaskProfit(milkingTask(100, 0));

        expect(fast.action.hoursNeeded).toBeCloseTo(slow.action.hoursNeeded / 2, 6);
        // Revenue is unchanged, so the whole gain is drink cost not spent
        expect(fast.totalProfit - slow.totalProfit).toBeCloseTo(10000 * (slow.action.hoursNeeded / 2), 6);
    });

    test('task speed cannot take an action under the 3 s floor', async () => {
        // The action panel already floored this action at 3 s (1200/hr). The game divides by task speed
        // before the floor, so a task badge buys nothing here; multiplying after it made 1800/hr
        actions.gathering = { ...gatheringAction({ drinkCostPerHour: 10000 }), actionsPerHour: 1200 };
        actions.production = {
            actionsPerHour: 1200,
            outputAmount: 1,
            outputPrice: 100,
            priceAfterTax: 100,
            materialCosts: [],
            totalTeaCostPerHour: 10000,
            efficiencyMultiplier: 1,
            hasMissingPrices: false,
        };
        market.expectedValues['/items/purples_gift'] = 0;
        game.taskSpeedBonus = 50;

        const gathering = await calculateTaskProfit(milkingTask(1200, 0));
        expect(gathering.action.hoursNeeded).toBeCloseTo(1, 6);

        game.initClientData.actionDetailMap['/actions/cooking/stew'] = { name: 'Stew' };
        const cooking = await calculateTaskProfit({ ...milkingTask(1200, 0), description: 'Cooking - Stew' });
        expect(cooking.action.hoursNeeded).toBeCloseTo(1, 6);
    });

    test('task speed still shortens an action that stays above the floor', async () => {
        // 4 s an action (900/hr) at +20% is 3.33 s: 1080/hr, under the 1200/hr ceiling
        actions.gathering = { ...gatheringAction(), actionsPerHour: 900 };
        market.expectedValues['/items/purples_gift'] = 0;
        game.taskSpeedBonus = 20;

        const result = await calculateTaskProfit(milkingTask(1080, 0));
        expect(result.action.hoursNeeded).toBeCloseTo(1, 6);
    });
});

describe('marginal value against the best alternative', () => {
    test('charges the task for the hours it takes from something better', async () => {
        actions.gathering = gatheringAction();
        market.expectedValues['/items/purples_gift'] = 0;
        actions.cachedStats = { '/actions/woodcutting/tree': { profitPerHour: 1000 } };

        const result = await calculateTaskProfit(milkingTask(100, 0));

        expect(result.bestAlternativePerHour).toBe(1000);
        expect(result.opportunityCost).toBeCloseTo(1000 * result.action.hoursNeeded, 6);
        expect(result.marginalProfit).toBeCloseTo(result.totalProfit - result.opportunityCost, 6);
        // The gross figure stays the headline and is untouched by the comparison
        expect(result.totalProfit).toBeGreaterThan(result.marginalProfit);
    });

    test('stays null when no alternative has been priced', async () => {
        actions.gathering = gatheringAction();
        market.expectedValues['/items/purples_gift'] = 0;

        const result = await calculateTaskProfit(milkingTask(100, 0));
        expect(result.marginalProfit).toBe(null);
        expect(result.opportunityCost).toBe(null);
    });
});

describe('Invigoration drinks', () => {
    test('a task reads the per-action figures the calculator mixed by actions, without weighing them again', async () => {
        market.expectedValues['/items/purples_gift'] = 0;
        game.initClientData.actionDetailMap['/actions/cooking/donut'] = { name: 'Donut' };
        // 780 actions an hour: 540 with the drinks as they are, 240 with them doubled. The calculator hands the
        // per-action fields out already averaged over those 780
        const gourmet = (540 * 0.12 + 240 * 0.24) / 780;
        const sugar = (540 * 0.9 + 240 * 0.8) / 780;
        actions.production = {
            actionsPerHour: 600,
            outputAmount: 1,
            outputPrice: 1000,
            priceAfterTax: 960,
            gourmetBonus: gourmet,
            materialCosts: [{ itemHrid: '/items/sugar', itemName: 'Sugar', amount: sugar, totalCost: sugar * 500 }],
            bonusRevenue: { bonusDrops: [] },
            totalTeaCostPerHour: 6000,
            efficiencyMultiplier: 780 / 600,
            hasMissingPrices: false,
        };
        // The outcomes behind the mix weigh by items made (profit-calculator's calculateProfit)
        const items = (540 * 1.12 + 240 * 1.24) / 1;
        const runs = [
            { weight: (540 * 1.12) / items, value: { actionsPerHour: 600, efficiencyMultiplier: 1.2 } },
            { weight: (240 * 1.24) / items, value: { actionsPerHour: 600, efficiencyMultiplier: 1.6 } },
        ];
        Object.defineProperty(actions.production, 'outcomeRuns', { value: runs, enumerable: false });

        const task = { description: 'Cooking - Donut', coinReward: 0, taskTokenReward: 0, quantity: 7800 };
        const result = await calculateTaskProfit(task);

        // 780 actions an hour: 540 with the drinks as they are, 240 with them doubled. 7,800 is 10 hours
        const hourly = 540 * (960 * 1.12 - 450) + 240 * (960 * 1.24 - 400) - 6000;
        expect(result.action.hoursNeeded).toBeCloseTo(10, 6);
        expect(result.totalProfit).toBeCloseTo(hourly * 10, 4);
        // The lines the card opens to are the same mix, so they still add up to the total
        const { gourmetBonus, materialCosts } = result.action.details;
        expect(materialCosts[0].amount * 7800).toBeCloseTo((540 * 0.9 + 240 * 0.8) * 10, 6);
        expect(7800 * (960 * (1 + gourmetBonus) - materialCosts[0].totalCost) - 60000).toBeCloseTo(hourly * 10, 4);
    });
});

describe('an output nobody quotes', () => {
    const cooking = { description: 'Cooking - Donut', coinReward: 0, taskTokenReward: 0, quantity: 10 };

    test.each([true, false])('says whether the sale price is a crafting-cost guess (%s)', async (guess) => {
        game.initClientData.actionDetailMap['/actions/cooking/donut'] = { name: 'Donut' };
        actions.production = {
            actionsPerHour: 1200,
            outputAmount: 1,
            outputPrice: 100,
            priceAfterTax: 96,
            outputPriceMissing: guess,
            outputPriceEstimated: guess,
            materialCosts: [],
            totalTeaCostPerHour: 0,
            efficiencyMultiplier: 1,
            hasMissingPrices: false,
        };

        const result = await calculateTaskProfit(cooking);

        expect(result.totalProfit).toBeCloseTo(960, 6);
        expect(result.action.outputPriceEstimated).toBe(guess);
    });
});

describe('formatTokenFigure', () => {
    const kmb = (n) => `${Math.round(n)}c`;

    test('a firm valuation reads as a plain figure', () => {
        expect(formatTokenFigure(1234, { isPartial: false, partialDrops: 0 }, kmb)).toBe('1234c');
    });

    test('a floor says how many drops it could not price', () => {
        expect(formatTokenFigure(1234, { isPartial: true, partialDrops: 3 }, kmb)).toBe('≥ 1234c (3 drops unpriced)');
    });

    test('one unpriced drop is singular', () => {
        expect(formatTokenFigure(1234, { isPartial: true, partialDrops: 1 }, kmb)).toBe('≥ 1234c (1 drop unpriced)');
    });

    test('the compact form keeps the marker and drops the count, for a tile', () => {
        expect(formatTokenFigure(1234, { isPartial: true, partialDrops: 3 }, kmb, true)).toBe('≥ 1234c');
        expect(formatTokenFigure(1234, { isPartial: true, isEstimated: true }, kmb, true)).toBe('≥ ~1234c');
        expect(formatTokenFigure(1234, { isEstimated: true }, kmb)).toBe('~1234c');
    });

    test('no valuation at all is treated as firm rather than throwing', () => {
        expect(formatTokenFigure(1234, null, kmb)).toBe('1234c');
    });
});
