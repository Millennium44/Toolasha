/**
 * Profit Calculator — material cost breakdown, community buff math, skill
 * lookup, production-action lookup and the crafting-cost fallback.
 * `calculateProfit` itself pulls in the full efficiency/bonus-revenue web and
 * is not exercised end-to-end here; these are the self-contained pieces it is
 * built from.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    settings: {},
    initData: null,
    itemDetails: {},
    resolvedPrices: {},
    partialPrices: new Set(),
    partialCrafts: new Set(),
    itemPrices: {},
    marketPrices: {},
    productionCosts: {},
    chainActions: {},
    skills: null,
    efficiencyContext: {},
    contextByType: {},
    buyMode: 'ask',
    bonusRevenue: null,
    bonusOptions: [],
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key],
        getSettingValue: (key, fallback) =>
            key === 'profitCalc_excludeSellTax' ? (mocks.settings[key] ?? fallback) : fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getItemDetails: (hrid) => mocks.itemDetails[hrid] ?? null,
        getSkills: () => mocks.skills,
        getActionDetails: (hrid) => mocks.initData?.actionDetailMap?.[hrid] ?? null,
        getCommunityBuffLevel: () => 0,
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../../utils/efficiency.js', () => ({
    gourmetBonusFor: () => 0,
    calculateEfficiencyMultiplier: (percent) => 1 + percent / 100,
    getActionEfficiencyContext: (action) => mocks.contextByType[action.type] ?? mocks.efficiencyContext,
}));
vi.mock('../../utils/bonus-revenue-calculator.js', () => ({
    calculateBonusRevenue: (_a, _b, _c, _d, options) => {
        mocks.bonusOptions.push(options);
        return mocks.bonusRevenue;
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    getProductionCost: (hrid, mode) => {
        const cost = mocks.productionCosts[hrid];
        return (typeof cost === 'object' ? cost[mode] : cost) ?? 0;
    },
}));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionChainActions: (hrid) => mocks.chainActions[hrid] ?? [],
    getProductionCostDetailed: (hrid, mode) => {
        const cost = mocks.productionCosts[hrid];
        return { cost: (typeof cost === 'object' ? cost[mode] : cost) ?? 0, partial: mocks.partialCrafts.has(hrid) };
    },
    getProductionCost: (hrid, mode) => {
        const cost = mocks.productionCosts[hrid];
        return (typeof cost === 'object' ? cost[mode] : cost) ?? 0;
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, options) =>
        (options?.enhancementLevel > 0
            ? mocks.marketPrices[`${hrid}:${options.enhancementLevel}`]
            : mocks.marketPrices[hrid]) ?? null,
    getItemPrices: (hrid) => mocks.itemPrices?.[hrid] ?? null,
    getPricingMode: (context, side) => (side === 'buy' ? mocks.buyMode : 'ask'),
}));
vi.mock('../../utils/profit-constants.js', async (importOriginal) => ({
    ...(await importOriginal()),
    MARKET_TAX: 0.02,
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculateActionsPerHour: (t) => (t > 0 ? 3600 / Math.max(3, t) : 0),
    // One unit's price, floored to whole coins as the real helper does
    calculatePriceAfterTax: (price, tax = 0.02) => Math.floor(price * (1 - tax) + 1e-9),
    calculateValueAfterTax: (price, tax = 0.02) => price * (1 - tax),
    calculateSaleTax: (price, tax = 0.02) => price - Math.floor(price * (1 - tax) + 1e-9),
    outputTaxRate: (tax = 0.02) => tax,
    calculateProfitPerAction: (perHour, actionsPerHour) => (actionsPerHour > 0 ? perHour / actionsPerHour : 0),
    calculateProfitPerDay: (perHour) => perHour * 24,
    calculateTeaCostsPerHour: () => ({ costs: [], totalCostPerHour: 0, hasMissingPrices: false }),
    createPriceCache: (fn) => fn,
    resolveItemPrice: (hrid, options) => {
        const key = options?.enhancementLevel > 0 ? `${hrid}:${options.enhancementLevel}` : hrid;
        return key in mocks.resolvedPrices
            ? {
                  price: mocks.resolvedPrices[key],
                  custom: false,
                  missing: false,
                  ...(mocks.partialPrices.has(key) ? { estimated: true, production: true, partial: true } : {}),
              }
            : { price: null, custom: false, missing: true };
    },
}));

const { default: profitCalculator } = await import('./profit-calculator.js');

beforeEach(() => {
    mocks.settings = {};
    mocks.bonusRevenue = null;
    mocks.initData = { actionDetailMap: {}, communityBuffTypeDetailMap: {} };
    mocks.itemDetails = {};
    mocks.resolvedPrices = {};
    mocks.partialPrices = new Set();
    mocks.partialCrafts = new Set();
    mocks.itemPrices = {};
    mocks.marketPrices = {};
    mocks.productionCosts = {};
    mocks.chainActions = {};
    mocks.skills = [];
    mocks.efficiencyContext = {};
    mocks.contextByType = {};
    mocks.buyMode = 'ask';
    profitCalculator._itemDetailMap = null;
    profitCalculator._actionDetailMap = null;
    profitCalculator._communityBuffMap = null;
});

/**
 * Add a craft to the chain that makes the upgrade item.
 * @param {string} hrid - The craft's action
 * @param {number} seconds - Its base time
 * @param {number} [level=1] - Its level requirement
 * @returns {void}
 */
function addChainAction(hrid, seconds, level = 1) {
    const type = `/action_types/${hrid.split('/')[2]}`;
    mocks.initData.actionDetailMap[hrid] = { type, baseTimeCost: seconds * 1e9, levelRequirement: { level } };
    (mocks.chainActions['/items/rune'] ??= []).push(hrid);
}

describe('calculateMaterialCosts', () => {
    test('applies the artisan reduction to regular inputs only', () => {
        mocks.itemDetails['/items/wood'] = { name: 'Wood' };
        mocks.resolvedPrices['/items/wood'] = 100;

        const actionDetails = { inputItems: [{ itemHrid: '/items/wood', count: 10 }] };
        const costs = profitCalculator.calculateMaterialCosts(actionDetails, 0.1);

        expect(costs[0].baseAmount).toBe(10);
        expect(costs[0].amount).toBeCloseTo(9, 6); // 10 * (1 - 0.1)
        expect(costs[0].totalCost).toBeCloseTo(900, 6);
    });

    test('coin inputs price at exactly 1, bypassing the resolver', () => {
        const actionDetails = { inputItems: [{ itemHrid: '/items/coin', count: 500 }] };
        mocks.itemDetails['/items/coin'] = { name: 'Coin' };

        const costs = profitCalculator.calculateMaterialCosts(actionDetails, 0);
        expect(costs[0].askPrice).toBe(1);
        expect(costs[0].totalCost).toBe(500);
    });

    test('upgrade items are not affected by the artisan reduction', () => {
        mocks.itemDetails['/items/rune'] = { name: 'Rune' };
        mocks.resolvedPrices['/items/rune'] = 1000;

        const actionDetails = { upgradeItemHrid: '/items/rune' };
        const costs = profitCalculator.calculateMaterialCosts(actionDetails, 0.5);

        expect(costs[0].amount).toBe(1); // untouched by 50% artisan reduction
        expect(costs[0].isUpgradeItem).toBe(true);
        expect(costs[0].totalCost).toBe(1000);
    });

    test('an upgrade item cheaper to craft than to buy is flagged and priced at craft cost', () => {
        mocks.settings.profitCalc_craftUpgradeItems = true;
        mocks.itemDetails['/items/rune'] = { name: 'Rune' };
        mocks.resolvedPrices['/items/rune'] = 1000; // market price
        mocks.productionCosts['/items/rune'] = 400; // cheaper to craft

        const costs = profitCalculator.calculateMaterialCosts({ upgradeItemHrid: '/items/rune' }, 0);

        expect(costs[0].isCrafted).toBe(true);
        expect(costs[0].askPrice).toBe(400);
    });

    test('a missing price is reported on the row rather than silently zeroed', () => {
        mocks.itemDetails['/items/mystery'] = { name: 'Mystery' };
        const costs = profitCalculator.calculateMaterialCosts(
            { inputItems: [{ itemHrid: '/items/mystery', count: 1 }] },
            0
        );
        expect(costs[0].missingPrice).toBe(true);
        expect(costs[0].totalCost).toBe(0);
    });

    test('a craft-cost price built with an unpriced input is flagged, not taken as the whole bill', () => {
        // 500 dragon leather where the leather is a craft of unpriced hide: the cost shown is a lower bound
        mocks.itemDetails['/items/dragon_leather'] = { name: 'Dragon Leather' };
        mocks.resolvedPrices['/items/dragon_leather'] = 40;
        mocks.partialPrices.add('/items/dragon_leather');
        const costs = profitCalculator.calculateMaterialCosts(
            { inputItems: [{ itemHrid: '/items/dragon_leather', count: 500 }] },
            0
        );
        expect(costs[0].missingPrice).toBe(true);
        expect(costs[0].totalCost).toBe(20000);
    });

    test('a crafted upgrade item whose chain has an unpriced leaf is flagged, not costed as complete', () => {
        mocks.settings.profitCalc_craftUpgradeItems = true;
        mocks.itemDetails['/items/belt_base'] = { name: 'Belt Base' };
        mocks.productionCosts['/items/belt_base'] = 400;
        mocks.partialCrafts.add('/items/belt_base');
        const costs = profitCalculator.calculateMaterialCosts({ upgradeItemHrid: '/items/belt_base' }, 0);
        expect(costs[0].isCrafted).toBe(true);
        expect(costs[0].missingPrice).toBe(true);
    });

    test('a recipe whose input is a lower-bound craft cost does not win on margin', () => {
        mocks.resolvedPrices['/items/out'] = 1000;
        mocks.resolvedPrices['/items/cheap'] = 1;
        mocks.partialPrices.add('/items/cheap');
        mocks.resolvedPrices['/items/fair'] = 300;
        const a = {
            actionHrid: 'a',
            action: { inputItems: [{ itemHrid: '/items/cheap', count: 1 }] },
            output: { itemHrid: '/items/out', count: 1 },
        };
        const b = {
            actionHrid: 'b',
            action: { inputItems: [{ itemHrid: '/items/fair', count: 1 }] },
            output: { itemHrid: '/items/out', count: 1 },
        };
        expect(profitCalculator.bestMarginCandidate([a, b])).toBe(b);
    });

    test('an item with no known details is skipped entirely, not included at zero', () => {
        const costs = profitCalculator.calculateMaterialCosts(
            { inputItems: [{ itemHrid: '/items/unknown', count: 1 }] },
            0
        );
        expect(costs).toHaveLength(0);
    });
});

describe('calculateCommunityBuffBonus', () => {
    test('zero buff level is zero bonus, no lookup needed', () => {
        expect(profitCalculator.calculateCommunityBuffBonus(0, '/action_types/milking')).toBe(0);
    });

    test('a buff that does not apply to this action type contributes nothing', () => {
        mocks.initData.communityBuffTypeDetailMap = {
            '/community_buff_types/production_efficiency': {
                usableInActionTypeMap: { '/action_types/cooking': true },
                buff: { flatBoost: 0.14, flatBoostLevelBonus: 0.003 },
            },
        };
        expect(profitCalculator.calculateCommunityBuffBonus(5, '/action_types/milking')).toBe(0);
    });

    test('applies the flat boost plus a per-level bonus above level 1', () => {
        mocks.initData.communityBuffTypeDetailMap = {
            '/community_buff_types/production_efficiency': {
                usableInActionTypeMap: { '/action_types/cooking': true },
                buff: { flatBoost: 0.14, flatBoostLevelBonus: 0.003 },
            },
        };
        // level 1: just the base 14%
        expect(profitCalculator.calculateCommunityBuffBonus(1, '/action_types/cooking')).toBeCloseTo(14, 6);
        // level 11: 14% + 10 * 0.3%
        expect(profitCalculator.calculateCommunityBuffBonus(11, '/action_types/cooking')).toBeCloseTo(17, 6);
    });
});

describe('getSkillLevel', () => {
    test('maps an action type hrid to its skill and reads the level', () => {
        const skills = [{ skillHrid: '/skills/milking', level: 42 }];
        expect(profitCalculator.getSkillLevel(skills, '/action_types/milking')).toBe(42);
    });

    test('an unknown skill defaults to level 1 rather than throwing', () => {
        expect(profitCalculator.getSkillLevel([], '/action_types/milking')).toBe(1);
    });
});

describe('findProductionAction', () => {
    test('finds the action whose outputItems include the target item', () => {
        mocks.initData.actionDetailMap = {
            '/actions/milking/cow': { outputItems: [{ itemHrid: '/items/milk', count: 1 }] },
        };
        const action = profitCalculator.findProductionAction('/items/milk');
        expect(action.actionHrid).toBe('/actions/milking/cow');
        expect(action.count).toBe(1);
    });

    test('returns null for an item nothing produces', () => {
        mocks.initData.actionDetailMap = { '/actions/milking/cow': { outputItems: [] } };
        expect(profitCalculator.findProductionAction('/items/nonexistent')).toBeNull();
    });

    describe('when two recipes yield the same item', () => {
        /**
         * Two ways to make one cheese: a cheap one and an expensive one, in that
         * order in the map so "the first action" is the wrong answer on purpose.
         * @returns {void}
         */
        function twoRecipes() {
            mocks.initData.actionDetailMap = {
                '/actions/cheesesmithing/wasteful_cheese': {
                    inputItems: [{ itemHrid: '/items/milk', count: 10 }],
                    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                },
                '/actions/cheesesmithing/thrifty_cheese': {
                    inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
                },
            };
            mocks.resolvedPrices['/items/milk'] = 100;
            mocks.resolvedPrices['/items/cheese'] = 2000;
        }

        test('a caller that names the recipe gets that one, not the first in the map', () => {
            twoRecipes();
            const action = profitCalculator.findProductionAction('/items/cheese', {
                actionHrid: '/actions/cheesesmithing/wasteful_cheese',
            });
            expect(action.actionHrid).toBe('/actions/cheesesmithing/wasteful_cheese');
        });

        test('a caller that names no recipe gets the best margin, not the first in the map', () => {
            twoRecipes();
            // wasteful: 2000 - 10*100 = 1000. thrifty: 2000 - 2*100 = 1800.
            const action = profitCalculator.findProductionAction('/items/cheese');
            expect(action.actionHrid).toBe('/actions/cheesesmithing/thrifty_cheese');
        });

        test('the ranking follows the prices, so the winner flips when they do', () => {
            twoRecipes();
            // Milk gets dear enough that ten of it is still ten of it — the cheap
            // recipe stays cheap, so this checks the reverse case honestly: make
            // the thrifty recipe's input the expensive one instead
            mocks.initData.actionDetailMap['/actions/cheesesmithing/thrifty_cheese'].inputItems = [
                { itemHrid: '/items/truffle', count: 1 },
            ];
            mocks.resolvedPrices['/items/truffle'] = 1900;

            const action = profitCalculator.findProductionAction('/items/cheese');
            expect(action.actionHrid).toBe('/actions/cheesesmithing/wasteful_cheese');
        });

        test('both candidates are reported, so a caller can tell there was a choice', () => {
            twoRecipes();
            const action = profitCalculator.findProductionAction('/items/cheese');
            expect(action.candidateActionHrids).toEqual([
                '/actions/cheesesmithing/wasteful_cheese',
                '/actions/cheesesmithing/thrifty_cheese',
            ]);
        });

        test('a recipe whose input cannot be priced loses rather than looking free', () => {
            twoRecipes();
            // The thrifty recipe would win on margin, but its input has no listing
            // and billing it at nothing is how a modest craft becomes a fortune
            delete mocks.resolvedPrices['/items/milk'];
            mocks.initData.actionDetailMap['/actions/cheesesmithing/wasteful_cheese'].inputItems = [
                { itemHrid: '/items/curd', count: 10 },
            ];
            mocks.resolvedPrices['/items/curd'] = 100;

            const action = profitCalculator.findProductionAction('/items/cheese');
            expect(action.actionHrid).toBe('/actions/cheesesmithing/wasteful_cheese');
        });

        test('an action hrid that does not produce the item falls back to the ranking', () => {
            twoRecipes();
            const action = profitCalculator.findProductionAction('/items/cheese', {
                actionHrid: '/actions/milking/cow',
            });
            expect(action.actionHrid).toBe('/actions/cheesesmithing/thrifty_cheese');
        });

        test('one recipe needs no ranking and still reports itself as the only candidate', () => {
            mocks.initData.actionDetailMap = {
                '/actions/milking/cow': { outputItems: [{ itemHrid: '/items/milk', count: 1 }] },
            };
            const action = profitCalculator.findProductionAction('/items/milk');
            expect(action.actionHrid).toBe('/actions/milking/cow');
            expect(action.candidateActionHrids).toEqual(['/actions/milking/cow']);
        });
    });
});

describe('calculateCraftingCostFallback', () => {
    test('sums priced inputs plus the upgrade item, divided by output count', () => {
        mocks.initData.actionDetailMap = {
            '/actions/craft/thing': {
                upgradeItemHrid: '/items/rune',
                inputItems: [{ itemHrid: '/items/wood', count: 4 }],
                outputItems: [{ itemHrid: '/items/thing', count: 2 }],
            },
        };
        const getCachedPrice = (hrid) => ({ '/items/rune': 100, '/items/wood': 10 })[hrid] ?? 0;

        const cost = profitCalculator.calculateCraftingCostFallback('/items/thing', getCachedPrice);
        // (100 + 4*10) / 2 = 70
        expect(cost).toBe(70);
    });

    test('an item with no crafting action falls back to zero', () => {
        mocks.initData.actionDetailMap = {};
        expect(profitCalculator.calculateCraftingCostFallback('/items/nothing', () => 0)).toBe(0);
    });

    test('does not derive an output value from only the priced subset of required inputs', () => {
        mocks.initData.actionDetailMap = {
            '/actions/cheesesmithing/cheese': {
                inputItems: [
                    { itemHrid: '/items/milk', count: 2 },
                    { itemHrid: '/items/unpriced_culture', count: 1 },
                ],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
        };

        expect(
            profitCalculator.calculateCraftingCostFallback('/items/cheese', (hrid) =>
                hrid === '/items/milk' ? 100 : null
            )
        ).toBe(0);
    });

    test('values coin inputs at face value when estimating an unlisted output', () => {
        mocks.initData.actionDetailMap = {
            '/actions/cheesesmithing/cheese': {
                inputItems: [{ itemHrid: '/items/coin', count: 500 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
        };

        expect(profitCalculator.calculateCraftingCostFallback('/items/cheese', () => null)).toBe(500);
    });

    test('uses the selected recipe when multiple actions produce the unlisted item', () => {
        mocks.initData.actionDetailMap = {
            '/actions/cheesesmithing/expensive_cheese': {
                inputItems: [{ itemHrid: '/items/milk', count: 10 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
            '/actions/cheesesmithing/cheap_cheese': {
                inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
        };

        expect(
            profitCalculator.calculateCraftingCostFallback(
                '/items/cheese',
                () => 100,
                '/actions/cheesesmithing/cheap_cheese'
            )
        ).toBe(200);
    });
});

describe('calculateProfit — upgrade-item crafting chain time', () => {
    /**
     * Minimal but complete efficiency context: `calculateProfit` destructures it
     * wholesale, so every field it reads has to exist even when it is zero.
     * @returns {object} the mocked context
     */
    function baseEfficiencyContext() {
        return {
            equipment: [],
            drinkSlots: [],
            drinkConcentration: 0,
            itemDetailMap: {},
            actionTime: 20,
            artisanBonus: 0,
            gourmetBonus: 0,
            processingBonus: 0,
            equipmentEfficiency: 0,
            equipmentEfficiencyItems: [],
            houseEfficiency: 0,
            teaEfficiency: 0,
            achievementEfficiency: 0,
            personalEfficiency: 0,
            actionLevelBonus: 0,
            teaSkillLevelBonus: 0,
            baseRequirement: 1,
            speedBonus: 0,
            personalSpeedBonus: 0,
            efficiencyBreakdown: { totalEfficiency: 0, levelEfficiency: 0, effectiveRequirement: 1, effectiveLevel: 1 },
            efficiencyMultiplier: 1,
        };
    }

    /**
     * An upgrade recipe whose upgrade item takes 30s of chain time to craft.
     * @returns {void}
     */
    function upgradeRecipe() {
        mocks.settings.profitCalc_craftUpgradeItems = true;
        mocks.efficiencyContext = baseEfficiencyContext();
        mocks.skills = [{ skillHrid: '/skills/cheesesmithing', level: 50 }];
        mocks.itemDetails['/items/upgraded'] = { name: 'Upgraded' };
        mocks.itemDetails['/items/rune'] = { name: 'Rune' };
        mocks.initData.actionDetailMap = {
            '/actions/cheesesmithing/upgrade': {
                type: '/action_types/cheesesmithing',
                baseTimeCost: 20e9,
                upgradeItemHrid: '/items/rune',
                inputItems: [],
                outputItems: [{ itemHrid: '/items/upgraded', count: 1 }],
            },
        };
        addChainAction('/actions/cheesesmithing/rune', 30);
        mocks.productionCosts['/items/rune'] = 400;
    }

    test('an unpriced upgrade item still charges the crafting chain time', async () => {
        upgradeRecipe();
        // no entry in resolvedPrices → resolveItemPrice returns price: null (unpriceable)

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        // 20s action + 30s chain, not the bare 20s the null-price branch used to leave
        expect(result.actionTime).toBeCloseTo(50, 6);
        // The chain time is inside the action time, and the result says so
        expect(result.upgradeChainCrafted).toBe(true);
    });

    test('an upgrade item the caller already holds adds no chain time, though it would be crafted otherwise', async () => {
        upgradeRecipe();

        const result = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemOwned: true });

        expect(result.actionTime).toBeCloseTo(20, 6);
        expect(result.upgradeChainCrafted).toBe(false);
    });

    test('an upgrade item cheaper on the market than to craft is bought, so no chain time', async () => {
        upgradeRecipe();
        mocks.resolvedPrices['/items/rune'] = 100; // cheaper than the 400 craft cost

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        expect(result.actionTime).toBeCloseTo(20, 6);
        expect(result.upgradeChainCrafted).toBe(false);
    });

    test('guild action speed shortens the crafting chain like it shortens the action', async () => {
        upgradeRecipe();
        mocks.efficiencyContext.guildSpeedBonus = 0.5;

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        // 20s action (already sped up in effCtx) + 30s chain / 1.5
        expect(result.actionTime).toBeCloseTo(40, 6);
    });

    test('the 3s minimum applies to each action, not to the action and its chain together', async () => {
        upgradeRecipe();
        mocks.chainActions = {};
        addChainAction('/actions/cheesesmithing/rune', 6); // 2.4s at +150% speed, so it takes 3s
        addChainAction('/actions/cheesesmithing/rune_base', 10); // 4s
        mocks.efficiencyContext.speedBonus = 1.5;
        mocks.efficiencyContext.actionTime = 2; // under the minimum too

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        expect(result.actionTime).toBeCloseTo(3 + 3 + 4, 6);
    });

    test('a chain action runs at its own efficiency, which a lower level requirement raises', async () => {
        upgradeRecipe();
        mocks.chainActions = {};
        addChainAction('/actions/cheesesmithing/rune', 30, 50);
        Object.assign(mocks.efficiencyContext, {
            efficiencyMultiplier: 1.2, // 10% from levels over a requirement of 90, 10% from gear
            efficiencyBreakdown: {
                totalEfficiency: 20,
                levelEfficiency: 10,
                effectiveRequirement: 90,
                effectiveLevel: 100,
            },
        });

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        // The chain action is 50 levels over its own requirement: 1.6x, so 30s of it costs 30 x 1.2 / 1.6 here
        expect(result.actionTime).toBeCloseTo(20 + 22.5, 6);
        // An hour holds the same number of both: 1.2 crafts per 42.5s
        expect(result.actionsPerHour * result.efficiencyMultiplier * (20 / 1.2 + 30 / 1.6)).toBeCloseTo(3600, 6);
    });

    test('a chain action below its requirement gets no level efficiency, never a negative one', async () => {
        upgradeRecipe();
        mocks.chainActions = {};
        addChainAction('/actions/cheesesmithing/rune', 30, 120);
        mocks.efficiencyContext.efficiencyBreakdown = { totalEfficiency: 0, levelEfficiency: 0, effectiveLevel: 100 };

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        expect(result.actionTime).toBeCloseTo(50, 6);
    });

    test('a chain action of another skill runs at the speed and efficiency of that skill', async () => {
        upgradeRecipe();
        mocks.chainActions = {};
        addChainAction('/actions/tailoring/rune', 30);
        mocks.efficiencyContext.speedBonus = 1;
        mocks.contextByType['/action_types/tailoring'] = {
            ...baseEfficiencyContext(),
            speedBonus: 0.5,
            efficiencyMultiplier: 2,
        };

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        expect(result.actionTime).toBeCloseTo(20 + 30 / 1.5 / 2, 6);
    });

    test('a bid-side buy mode decides craft-vs-buy on the bid-priced craft cost', async () => {
        upgradeRecipe();
        mocks.buyMode = 'bid';
        mocks.resolvedPrices['/items/rune'] = 1000; // bid-side market price
        mocks.productionCosts['/items/rune'] = { ask: 1050, bid: 850 };

        const result = await profitCalculator.calculateProfit('/items/upgraded');

        // Crafting at bid (850) beats buying at bid (1000): chain time charged, cost 850
        expect(result.actionTime).toBeCloseTo(50, 6);
        expect(result.materialCosts[0].isCrafted).toBe(true);
        expect(result.materialCosts[0].askPrice).toBe(850);
    });
});

describe('calculateProfit — itemPrice reconciliation', () => {
    /**
     * A one-input recipe with no upgrade item, priced entirely through
     * `resolveItemPrice`/`getItemPrices` — the minimum shape `calculateProfit` needs.
     * @returns {void}
     */
    function simpleRecipe() {
        mocks.efficiencyContext = {
            equipment: [],
            drinkSlots: [],
            drinkConcentration: 0,
            itemDetailMap: {},
            actionTime: 10,
            artisanBonus: 0,
            gourmetBonus: 0,
            processingBonus: 0,
            equipmentEfficiency: 0,
            equipmentEfficiencyItems: [],
            houseEfficiency: 0,
            teaEfficiency: 0,
            achievementEfficiency: 0,
            personalEfficiency: 0,
            actionLevelBonus: 0,
            teaSkillLevelBonus: 0,
            baseRequirement: 1,
            speedBonus: 0,
            personalSpeedBonus: 0,
            efficiencyBreakdown: { totalEfficiency: 0, levelEfficiency: 0, effectiveRequirement: 1, effectiveLevel: 1 },
            efficiencyMultiplier: 1,
        };
        mocks.skills = [{ skillHrid: '/skills/cheesesmithing', level: 50 }];
        mocks.itemDetails['/items/cheese'] = { name: 'Cheese' };
        mocks.itemDetails['/items/milk'] = { name: 'Milk' };
        mocks.initData.actionDetailMap = {
            '/actions/cheesesmithing/cheese': {
                type: '/action_types/cheesesmithing',
                baseTimeCost: 10e9,
                inputItems: [{ itemHrid: '/items/milk', count: 1 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
        };
        mocks.resolvedPrices['/items/milk'] = 10;
        mocks.resolvedPrices['/items/cheese'] = 100;
    }

    describe('the personal-use sell-tax exclusion', () => {
        test('off (the default): tax is deducted and the result is not flagged', async () => {
            simpleRecipe();
            mocks.marketPrices['/items/cheese'] = 100;

            const result = await profitCalculator.calculateProfit('/items/cheese');

            // 360 cheese/hr at 100, 2% tax in this file's mocked constants
            expect(result.revenuePerHour).toBe(36000);
            expect(result.marketTax).toBeCloseTo(720, 6);
            expect(result.profitPerHour).toBeCloseTo(36000 - 3600 - 720, 6);
            expect(result.excludeSellTax).toBe(false);
        });

        test('on: no tax is deducted, revenue is unchanged, and the result is flagged', async () => {
            simpleRecipe();
            mocks.marketPrices['/items/cheese'] = 100;
            mocks.settings.profitCalc_excludeSellTax = true;

            const result = await profitCalculator.calculateProfit('/items/cheese');

            expect(result.revenuePerHour).toBe(36000);
            expect(result.marketTax).toBe(0);
            expect(result.profitPerHour).toBeCloseTo(36000 - 3600, 6);
            expect(result.excludeSellTax).toBe(true);
        });

        test('container bonus drops are valued gross only while the exclusion applies', async () => {
            simpleRecipe();
            mocks.marketPrices['/items/cheese'] = 100;
            mocks.settings.profitCalc_excludeSellTax = true;
            mocks.bonusOptions.length = 0;

            await profitCalculator.calculateProfit('/items/cheese');
            expect(mocks.bonusOptions.at(-1)).toEqual({ grossContainers: true });

            await profitCalculator.calculateProfit('/items/cheese', { keepSellTax: true });
            expect(mocks.bonusOptions.at(-1)).toEqual({ grossContainers: false });
        });

        test('an output at 6 nets 5 a unit: the tax is 1 coin each, and a market-priced bonus drop pays its own', async () => {
            simpleRecipe();
            mocks.marketPrices['/items/cheese'] = 6;
            mocks.bonusRevenue = {
                totalBonusRevenue: 60,
                taxExemptBonusRevenue: 0,
                bonusDrops: [{ itemHrid: '/items/shard', dropsPerHour: 10, priceEach: 6, revenuePerHour: 60 }],
            };

            const result = await profitCalculator.calculateProfit('/items/cheese');

            // 360 cheese at a tax of 1 (6 nets 5), plus 10 shards at 1; 4% of the revenue would have been 0.24 each
            expect(result.marketTax).toBeCloseTo(370, 6);
        });

        test('keepSellTax ignores the setting, for consumers that value output as a sale', async () => {
            simpleRecipe();
            mocks.marketPrices['/items/cheese'] = 100;
            mocks.settings.profitCalc_excludeSellTax = true;

            const result = await profitCalculator.calculateProfit('/items/cheese', { keepSellTax: true });

            expect(result.marketTax).toBeCloseTo(720, 6);
            expect(result.profitPerHour).toBeCloseTo(36000 - 3600 - 720, 6);
            expect(result.excludeSellTax).toBe(false);
        });
    });

    test('already-net container bonuses avoid a second tax in production profit', async () => {
        simpleRecipe();
        mocks.marketPrices['/items/cheese'] = 100;
        mocks.efficiencyContext.efficiencyMultiplier = 2;
        mocks.bonusRevenue = {
            totalBonusRevenue: 1000,
            taxExemptBonusRevenue: 600,
            bonusDrops: [
                { itemHrid: '/items/shard', dropsPerHour: 4, priceEach: 100, revenuePerHour: 400 },
                { itemHrid: '/items/chest', dropsPerHour: 6, priceEach: 100, revenuePerHour: 600, taxExempt: true },
            ],
        };

        const result = await profitCalculator.calculateProfit('/items/cheese');

        // 720 items at 100, material cost 7200; bonus 2000 includes 1200 net EV.
        expect(result.revenuePerHour).toBe(72000);
        expect(result.profitPerHour).toBeCloseTo(72800 * 0.98 + 1200 - 7200, 6);
        expect(result.bonusRevenue.totalBonusRevenue).toBe(1000);
    });

    // profit-calculator.js used to read the tooltipped item's own ask/bid straight off
    // `marketAPI.getPrice`, bypassing the value-map reconciliation `getItemPrices` (and the
    // output price a few lines below) already goes through. An item whose live order book is
    // empty but which the value-filling patch still prices came back {ask: 0, bid: 0} from
    // that raw call, which made every `itemPrice.ask > 0` gate downstream (the tooltip's
    // profit-vs-cost-only switch, the own-use "buy" figure) report "no market data" for an
    // item this very function had just priced and computed a profit for.
    test('itemPrice comes from the reconciled getItemPrices, not the raw order book', async () => {
        simpleRecipe();
        // The raw order book is empty (marketplace.js mock always returns null), but the
        // value-filling patch still prices the item — getItemPrices reports that.
        mocks.itemPrices['/items/cheese'] = {
            ask: 120,
            bid: 110,
            average: 115,
            askEstimated: true,
            bidEstimated: true,
        };

        const result = await profitCalculator.calculateProfit('/items/cheese');

        expect(result.itemPrice).toEqual({ ask: 120, bid: 110, average: 115, askEstimated: true, bidEstimated: true });
    });

    test('material cost per unit spreads the inputs over the gourmet copies too', async () => {
        simpleRecipe();
        mocks.efficiencyContext.gourmetBonus = 0.25;
        mocks.initData.actionDetailMap['/actions/cheesesmithing/cheese'].inputItems[0].count = 10;

        const result = await profitCalculator.calculateProfit('/items/cheese');

        // 10 milk × 10 = 100 per action, 1.25 cheese per action
        expect(result.costPerItem).toBeCloseTo(80, 6);
        expect(result.totalItemsPerHour).toBeCloseTo(360 * 1.25, 6);
    });

    test('falls back to {ask: 0, bid: 0} when even the reconciled lookup has nothing', async () => {
        simpleRecipe();
        // mocks.itemPrices has no entry for '/items/cheese' → getItemPrices returns null

        const result = await profitCalculator.calculateProfit('/items/cheese');

        expect(result.itemPrice).toEqual({ ask: 0, bid: 0 });
    });

    test('a partly priced recipe cannot turn an unlisted output into an estimated sale', async () => {
        simpleRecipe();
        mocks.initData.actionDetailMap['/actions/cheesesmithing/cheese'].inputItems.push({
            itemHrid: '/items/unpriced_culture',
            count: 1,
        });
        mocks.itemDetails['/items/unpriced_culture'] = { name: 'Unpriced Culture' };
        mocks.marketPrices['/items/milk'] = 10;
        delete mocks.resolvedPrices['/items/cheese'];

        const result = await profitCalculator.calculateProfit('/items/cheese');

        expect(result.outputPrice).toBe(0);
        expect(result.outputPriceMissing).toBe(true);
        expect(result.outputPriceEstimated).toBe(false);
        expect(result.hasMissingPrices).toBe(true);
    });

    test('an unlisted output uses the specifically requested recipe for its cost estimate', async () => {
        simpleRecipe();
        mocks.initData.actionDetailMap = {
            '/actions/cheesesmithing/expensive_cheese': {
                type: '/action_types/cheesesmithing',
                baseTimeCost: 10e9,
                inputItems: [{ itemHrid: '/items/milk', count: 10 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
            '/actions/cheesesmithing/cheap_cheese': {
                type: '/action_types/cheesesmithing',
                baseTimeCost: 10e9,
                inputItems: [{ itemHrid: '/items/milk', count: 2 }],
                outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
            },
        };
        mocks.marketPrices['/items/milk'] = 10;
        delete mocks.resolvedPrices['/items/cheese'];

        const result = await profitCalculator.calculateProfit('/items/cheese', {
            actionHrid: '/actions/cheesesmithing/cheap_cheese',
        });

        expect(result.actionHrid).toBe('/actions/cheesesmithing/cheap_cheese');
        expect(result.outputPrice).toBe(20);
        expect(result.outputPriceEstimated).toBe(true);
    });
});

describe('calculateMaterialCosts — provenance of a craft-substituted upgrade price', () => {
    test('the craft cost is flagged estimated, like the resolver flags its own fallback', () => {
        mocks.settings.profitCalc_craftUpgradeItems = true;
        mocks.itemDetails['/items/rune'] = { name: 'Rune' };
        mocks.resolvedPrices['/items/rune'] = 1000;
        mocks.productionCosts['/items/rune'] = 400;

        const costs = profitCalculator.calculateMaterialCosts({ upgradeItemHrid: '/items/rune' }, 0);

        expect(costs[0].isCrafted).toBe(true);
        expect(costs[0].estimatedPrice).toBe(true);
    });
});

describe('calculateProfit — enhancement carried through an upgrade craft', () => {
    function setup({ retainAll = false } = {}) {
        mocks.efficiencyContext = {
            equipment: [],
            drinkSlots: [],
            drinkConcentration: 0,
            itemDetailMap: {},
            actionTime: 20,
            artisanBonus: 0,
            gourmetBonus: 0,
            processingBonus: 0,
            equipmentEfficiency: 0,
            equipmentEfficiencyItems: [],
            houseEfficiency: 0,
            teaEfficiency: 0,
            achievementEfficiency: 0,
            personalEfficiency: 0,
            actionLevelBonus: 0,
            teaSkillLevelBonus: 0,
            baseRequirement: 1,
            speedBonus: 0,
            personalSpeedBonus: 0,
            efficiencyBreakdown: { totalEfficiency: 0, levelEfficiency: 0, effectiveRequirement: 1, effectiveLevel: 1 },
            efficiencyMultiplier: 1,
        };
        mocks.skills = [{ skillHrid: '/skills/cheesesmithing', level: 50 }];
        mocks.itemDetails['/items/upgraded'] = { name: 'Upgraded' };
        mocks.itemDetails['/items/rune'] = { name: 'Rune' };
        mocks.initData.actionDetailMap = {
            '/actions/cheesesmithing/upgrade': {
                type: '/action_types/cheesesmithing',
                baseTimeCost: 20e9,
                upgradeItemHrid: '/items/rune',
                retainAllEnhancement: retainAll,
                inputItems: [],
                outputItems: [{ itemHrid: '/items/upgraded', count: 1 }],
            },
        };
        mocks.resolvedPrices['/items/rune'] = 100;
        mocks.resolvedPrices['/items/rune:5'] = 5000;
        mocks.marketPrices['/items/upgraded'] = 1000;
        mocks.marketPrices['/items/upgraded:3'] = 2000;
        mocks.marketPrices['/items/upgraded:4'] = 4000;
        mocks.marketPrices['/items/upgraded:5'] = 9000;
    }

    test('a +5 input is bought at +5 and the +3.5 output is a floor/ceil mix', async () => {
        setup();
        const result = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemLevel: 5 });

        expect(result.materialCosts[0].askPrice).toBe(5000);
        // 5 x 0.7 = 3.5: half +3, half +4
        expect(result.outputPrice).toBeCloseTo(3000, 6);
    });

    test('an enhanced output exposes its weighted floor/ceil variants for the liquidity cap', async () => {
        setup();
        const enhanced = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemLevel: 5 });
        expect(enhanced.outputVariants).toEqual([
            { itemHrid: '/items/upgraded', enhancementLevel: 3, weight: 0.5 },
            { itemHrid: '/items/upgraded', enhancementLevel: 4, weight: 0.5 },
        ]);

        const plain = await profitCalculator.calculateProfit('/items/upgraded');
        expect(plain.outputVariants).toBeNull();
    });

    test('an expected (averaged) enhanced price is taxed unfloored, a listing price is floored', async () => {
        setup();
        // Expected output (2001 + 4000) / 2 = 3000.5: an average, not a listing, so no whole-coin floor
        mocks.marketPrices['/items/upgraded:3'] = 2001;
        const enhanced = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemLevel: 5 });
        expect(enhanced.outputPrice).toBeCloseTo(3000.5, 6);
        expect(enhanced.priceAfterTax).toBeCloseTo(3000.5 * 0.98, 6);

        // A plain output is one listing and floors: 1001 * 0.98 = 981.0
        mocks.marketPrices['/items/upgraded'] = 1005;
        const plain = await profitCalculator.calculateProfit('/items/upgraded');
        expect(plain.priceAfterTax).toBe(Math.floor(1005 * 0.98));
    });

    test('a recipe that retains enhancement carries the whole level', async () => {
        setup({ retainAll: true });
        const result = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemLevel: 5 });
        expect(result.outputPrice).toBe(9000);
    });

    test('a ceil level nobody lists is priced at the floor level', async () => {
        setup();
        delete mocks.marketPrices['/items/upgraded:4'];
        const result = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemLevel: 5 });
        expect(result.outputPrice).toBeCloseTo(2000, 6);
    });

    test('an enhanced output with no listing at its floor level is left unpriced, not valued as a +0 craft', async () => {
        setup();
        delete mocks.marketPrices['/items/upgraded:3'];
        mocks.marketPrices['/items/rune'] = 100; // so a +0 craft estimate would exist
        const result = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemLevel: 5 });
        expect(result.outputPriceMissing).toBe(true);
        expect(result.outputPriceEstimated).toBe(false);
        expect(result.outputPrice).toBe(0);
        expect(result.hasMissingPrices).toBe(true);
    });

    test('an enhanced input is bought, so the +0 upgrade item chain time is not charged', async () => {
        setup();
        mocks.settings.profitCalc_craftUpgradeItems = true;
        addChainAction('/actions/cheesesmithing/rune', 30);
        mocks.productionCosts['/items/rune'] = 400;
        mocks.resolvedPrices['/items/rune'] = 1000; // crafting would win at +0

        const plain = await profitCalculator.calculateProfit('/items/upgraded');
        const enhanced = await profitCalculator.calculateProfit('/items/upgraded', { upgradeItemLevel: 5 });

        expect(plain.actionTime).toBeCloseTo(50, 6);
        expect(enhanced.actionTime).toBeCloseTo(20, 6);
    });

    test('no selected stack leaves the +0 valuation untouched', async () => {
        setup();
        const result = await profitCalculator.calculateProfit('/items/upgraded');
        expect(result.materialCosts[0].askPrice).toBe(100);
        expect(result.outputPrice).toBe(1000);
    });
});

describe('cached game data maps after a game patch', () => {
    test('a new client data copy is read, not the maps cached from the old one', () => {
        const recipe = { hrid: '/actions/cooking/dragon_stew', outputItems: [{ itemHrid: '/items/dragon_stew' }] };
        expect(profitCalculator.getActionDetailMap()['/actions/cooking/dragon_stew']).toBeUndefined();
        expect(profitCalculator.getItemDetailMap()['/items/dragon_stew']).toBeUndefined();

        // The data manager swaps in a whole new copy carrying a recipe the patch added
        mocks.initData = {
            actionDetailMap: { '/actions/cooking/dragon_stew': recipe },
            itemDetailMap: { '/items/dragon_stew': { name: 'Dragon Stew' } },
            communityBuffTypeDetailMap: { '/community_buff_types/new': {} },
        };

        expect(profitCalculator.getActionDetailMap()['/actions/cooking/dragon_stew']).toBe(recipe);
        expect(profitCalculator.getItemDetailMap()['/items/dragon_stew'].name).toBe('Dragon Stew');
        expect(profitCalculator.getCommunityBuffMap()).toHaveProperty('/community_buff_types/new');
    });
});
