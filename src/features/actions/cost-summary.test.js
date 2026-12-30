/** @vitest-environment happy-dom
 *
 * Tests for the Cost Summary card's direct-cost arithmetic, and for what redraws the card.
 */

import { describe, test, expect, vi } from 'vitest';

const prices = vi.hoisted(() => ({ byHrid: {} }));
const buying = vi.hoisted(() => ({ quote: null, details: null, asked: null, ironCow: false, byLevel: null }));

vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => buying.ironCow,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: { getItemDetails: () => buying.details, on: () => {}, off: () => {} },
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, options = {}) => {
        const key = options.enhancementLevel > 0 ? `${hrid}@${options.enhancementLevel}` : hrid;
        return key in prices.byHrid ? prices.byHrid[key] : null;
    },
    getItemPriceInfo: (hrid, options = {}) => {
        buying.asked = options;
        // A sell-side read would see a different, higher figure
        if (options.side !== 'buy') return { price: 999, source: 'book', estimated: false };
        if (buying.byLevel) {
            const price = buying.byLevel[options.enhancementLevel] ?? null;
            return { price, source: price === null ? null : 'book', estimated: false };
        }
        return buying.quote ?? { price: null, source: null, estimated: false };
    },
    formatPrice: (value) => String(value),
}));

const bills = vi.hoisted(() => []);
vi.mock('../../utils/material-calculator.js', () => ({
    calculateMaterialRequirements: (...args) => {
        bills.push(args[3].upgradeItemLevel);
        return [];
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getPricingModeLabel: () => '' },
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: (panel) => panel.querySelector('input'),
    attachInputListeners: () => {},
    performInitialUpdate: () => {},
    onActionPanelsRefresh: () => () => {},
    onDetailPanel: () => () => {},
    resolveDetailPanel: () => ({
        actionHrid: '/actions/cheesesmithing/verdant_helmet',
        actionDetails: {
            type: '/action_types/cheesesmithing',
            upgradeItemHrid: '/items/cheese_helmet',
            inputItems: [{ itemHrid: '/items/verdant_cheese', count: 1 }],
        },
    }),
}));
vi.mock('./panel-loadout-context.js', () => ({
    underPanelPick: (_panel, _type, draw) => draw(),
    watchPanelLoadout: () => () => {},
}));
vi.mock('../../features/crafting-plan/crafting-plan-calculator.js', () => ({ computeBestCraftingPlan: () => null }));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));

const { default: costSummary, computeDirectCosts, computeBuyCost } = await import('./cost-summary.js');
const { upgradeOutputLevels } = await import('../../utils/upgrade-enhancement.js');

function material(overrides = {}) {
    return {
        itemHrid: '/items/wood',
        itemName: 'Wood',
        required: 10,
        have: 0,
        queued: 0,
        available: 0,
        missing: 10,
        isTradeable: true,
        isUpgradeItem: false,
        ...overrides,
    };
}

describe('computeDirectCosts', () => {
    test('a levelled upgrade line is priced at its own level, and unpriced there is flagged', () => {
        prices.byHrid = { '/items/staff': 10, '/items/staff@3': 500 };
        const line = material({ itemHrid: '/items/staff', required: 1, missing: 1, enhancementLevel: 3 });
        expect(computeDirectCosts([line])).toMatchObject({ directCost: 500, missingCost: 500 });

        prices.byHrid = { '/items/staff': 10 };
        expect(computeDirectCosts([line])).toMatchObject({ directComplete: false, missingComplete: false });
    });

    test('prices an ordinary tradeable material at its buy-side quote', () => {
        prices.byHrid = { '/items/wood': 50 };

        const result = computeDirectCosts([material({ required: 10, missing: 4 })]);

        expect(result.directCost).toBe(500);
        expect(result.missingCost).toBe(200);
        expect(result.directComplete).toBe(true);
        expect(result.missingComplete).toBe(true);
    });

    test('a tradeable material with no market quote flags both totals as partial', () => {
        prices.byHrid = {};

        const result = computeDirectCosts([material({ itemHrid: '/items/mystery', required: 5, missing: 5 })]);

        expect(result.directCost).toBe(0);
        expect(result.directComplete).toBe(false);
        expect(result.missingComplete).toBe(false);
    });

    test('a non-tradeable, non-coin material is skipped without pricing it', () => {
        prices.byHrid = {};

        const result = computeDirectCosts([
            material({ itemHrid: '/items/quest_token', isTradeable: false, required: 3, missing: 3 }),
        ]);

        expect(result.directCost).toBe(0);
    });

    test('a non-tradeable, non-coin material marks the totals partial rather than complete-looking', () => {
        prices.byHrid = {};

        const result = computeDirectCosts([
            material({ itemHrid: '/items/quest_token', isTradeable: false, required: 3, missing: 3 }),
        ]);

        expect(result.directComplete).toBe(false);
        expect(result.missingComplete).toBe(false);
    });

    test('a non-tradeable material already fully held leaves the missing total complete', () => {
        prices.byHrid = {};

        const result = computeDirectCosts([
            material({ itemHrid: '/items/quest_token', isTradeable: false, required: 3, missing: 0 }),
        ]);

        expect(result.directComplete).toBe(false);
        expect(result.missingComplete).toBe(true);
    });

    test('coin is priced at exactly 1 regardless of its own isTradeable flag', () => {
        // Some tier-0 recipes pay their upgrade slot in coin outright — the same case
        // profit-calculator.js special-cases when totaling material costs. Coin has no
        // market listing (you cannot list currency), so before this fix it fell into
        // either the "not tradeable" skip or the "no price" branch and its cost was
        // dropped from the total, undercounting the recipe's real direct cost.
        prices.byHrid = { '/items/wood': 50 };

        const withoutCoin = computeDirectCosts([material({ required: 10, missing: 10 })]);
        const withCoin = computeDirectCosts([
            material({ required: 10, missing: 10 }),
            material({
                itemHrid: '/items/coin',
                itemName: 'Coin',
                isTradeable: false,
                isUpgradeItem: true,
                required: 300,
                missing: 300,
            }),
        ]);

        expect(withCoin.directCost).toBe(withoutCoin.directCost + 300);
        expect(withCoin.missingCost).toBe(withoutCoin.missingCost + 300);
        // Coin's price is never in question, so it must not trip the partial flag either.
        expect(withCoin.directComplete).toBe(true);
        expect(withCoin.missingComplete).toBe(true);
    });

    test('an empty material list costs nothing and is never flagged partial', () => {
        expect(computeDirectCosts([])).toEqual({
            directCost: 0,
            missingCost: 0,
            directComplete: true,
            missingComplete: true,
        });
    });
});

describe('computeBuyCost', () => {
    const quote = (price, source = 'book') => ({ price, source, estimated: source === 'value' });

    test('prices the finished item at the buy side of the profit pricing mode', () => {
        buying.details = { isTradable: true };
        buying.quote = quote(40);
        expect(computeBuyCost('/items/cheese', 3)).toEqual({ cost: 120, estimated: false });
        expect(buying.asked).toEqual({ context: 'profit', side: 'buy', enhancementLevel: 0 });
    });

    test('no buy price is no figure, never 0 or the sell price', () => {
        buying.details = { isTradable: true };
        buying.quote = null;
        expect(computeBuyCost('/items/cheese', 3)).toEqual({ cost: null, estimated: false });
    });

    test('a value-map stand-in is reported as an estimate', () => {
        buying.details = { isTradable: true };
        buying.quote = quote(40, 'value');
        expect(computeBuyCost('/items/cheese', 1)).toEqual({ cost: 40, estimated: true });
    });

    test('an Iron Cow character cannot buy, so a vendor value is not shown as a buy cost', () => {
        buying.ironCow = true;
        buying.details = { isTradable: true };
        buying.quote = quote(40, 'vendor');
        expect(computeBuyCost('/items/cheese', 1).cost).toBeNull();
        buying.ironCow = false;
    });

    test('an untradable item cannot be bought, unless the player set a custom price for it', () => {
        buying.details = {};
        buying.quote = quote(40, 'value');
        expect(computeBuyCost('/items/cape', 1).cost).toBeNull();
        buying.quote = quote(40, 'custom');
        expect(computeBuyCost('/items/cape', 1).cost).toBe(40);
    });

    test('a craft from an enhanced copy is compared with buying at the levels it can come out at', () => {
        buying.details = { isTradable: true };
        buying.byLevel = { 0: 10, 3: 100, 4: 200, 5: 400 };
        // +5 carries 3.5 levels: +3 or +4, evenly
        expect(computeBuyCost('/items/sword', 2, upgradeOutputLevels(5)).cost).toBe(300);
        expect(computeBuyCost('/items/sword', 1, upgradeOutputLevels(5, { retainAll: true })).cost).toBe(400);
        expect(computeBuyCost('/items/sword', 1, upgradeOutputLevels(0)).cost).toBe(10);
        buying.byLevel = { 0: 10, 3: 100 };
        expect(computeBuyCost('/items/sword', 1, upgradeOutputLevels(5)).cost).toBeNull();
        buying.byLevel = null;
    });
});

describe('a pick in the upgrade slot', () => {
    test('redraws the card, until the feature is disabled', async () => {
        vi.useFakeTimers();
        document.body.innerHTML =
            '<div class="SkillActionDetail_skillActionDetail__x"><input value="1">' +
            '<div class="SkillActionDetail_upgradeItemSelectorInput__x"></div></div>';
        const slot = document.querySelector('[class*="upgradeItemSelectorInput"]');
        const pick = async (badge) => {
            slot.innerHTML =
                '<svg><use href="/static/media/items_sprite.abc.svg#cheese_helmet"></use></svg>' +
                `<div class="Item_enhancementLevel__x">${badge}</div>`;
            await vi.advanceTimersByTimeAsync(0);
        };

        costSummary.initialize();
        await pick('+2');
        costSummary.cleanup();
        await pick('+3');
        expect(bills).toEqual([2]);

        costSummary.initialize();
        await pick('+4');
        expect(bills).toEqual([2, 4]);

        costSummary.cleanup();
        document.body.innerHTML = '';
        vi.useRealTimers();
    });
});
