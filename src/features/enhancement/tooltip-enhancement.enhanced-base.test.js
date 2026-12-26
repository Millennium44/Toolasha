/**
 * The "Craft from <base> +N" line of the enhancement section (item tooltip and the Enhance any item calculator).
 *
 * Prices are the live asks of 2026-12-26; the bench is the real Markov solve, made weak by its level.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as mathjs from 'mathjs';

const GEMINI = '/items/gemini_gloves';
const CHRONO = '/items/chrono_gloves';
const SIGIL = '/items/gemini_sigil';
const RADIANT = '/items/radiant_gloves';
const ESSENCE = '/items/essence';
const RECIPE = '/actions/tailoring/gemini_gloves';
const M = 1_000_000;

const state = vi.hoisted(() => ({ books: {}, custom: {}, ironCow: false, tailoring: 125, recipe: {}, gameData: null }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getAchievementBuffFlatBoost: () => 0,
        getSkills: () => [{ skillHrid: '/skills/tailoring', level: state.tailoring }],
        characterData: null,
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        isFeatureEnabled: () => false,
        getSetting: () => false,
        getSettingValue: (_key, fallback) => fallback,
        COLOR_MIRROR: '#fff',
        COLOR_BORDER: '#fff',
        COLOR_TOOLTIP_INFO: '#fff',
        COLOR_TOOLTIP_PROFIT: '#fff',
        COLOR_TOOLTIP_LOSS: '#fff',
        COLOR_XP_RATE: '#fff',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: () => {},
        getPrice: (hrid, level = 0) => state.books[`${hrid}:${level}`] ?? null,
        // Moves with the feed: the recipe-cost memo is keyed on it
        get priceVersion() {
            return JSON.stringify(state.books);
        },
    },
}));
const pricingModeOf = (context, side) => {
    if (!context || context === 'networth') return 'ask';
    return side === 'sell' ? 'bid' : 'ask';
};
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: pricingModeOf,
    getItemPriceInfo: (hrid, { mode, context, side = 'sell', enhancementLevel = 0 } = {}) => {
        const quote = state.books[`${hrid}:${enhancementLevel}`];
        if (!quote) return { price: null, source: null, estimated: false };
        const ask = quote.ask > 0 ? quote.ask : quote.bid > 0 ? quote.bid : null;
        const bid = quote.bid > 0 ? quote.bid : ask;
        if (ask === null) return { price: null, source: null, estimated: false };
        const price = (mode || pricingModeOf(context, side)) === 'bid' ? bid : ask;
        return { price, source: 'book', estimated: false };
    },
    getItemPrice: (hrid) => state.books[`${hrid}:0`]?.ask ?? 0,
    getItemPrices: (hrid, level = 0) => state.books[`${hrid}:${level}`] ?? null,
}));

vi.mock('../../utils/action-context.js', () => {
    const resolveActionContext = () => ({ equipment: new Map(), drinks: [] });
    return { resolveActionContext, resolveLoadoutContext: resolveActionContext };
});
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => state.ironCow,
    getIronCowValuationMode: () => 'market',
}));
vi.mock('../../utils/tea-parser.js', () => ({
    parseArtisanBonus: () => 0,
    getDrinkConcentration: () => 0,
    parseTeaSkillLevelBonus: () => 0,
    parseActionLevelBonus: () => 0,
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: (hrid, level = 0, side = 'sell') => state.custom[`${hrid}:${level}:${side}`] ?? null,
}));
vi.mock('../../utils/game-lookups.js', () => ({ getShopCoinCost: () => 0, getShopCoinOnlyCost: () => 0 }));

const { buildEnhancementTooltipHTML, calculateEnhancementPath, enhancedBaseCraft } =
    await import('./tooltip-enhancement.js');

const bench = (enhancingLevel) => ({
    enhancingLevel,
    houseLevel: 0,
    toolBonus: 0,
    speedBonus: 0,
    experienceBonus: 0,
    guzzlingBonus: 1,
    blessedTeaBonus: 0.01,
    teas: { blessed: false },
});
const ask = (hrid, level, millions) => {
    state.books[`${hrid}:${level}`] = { ask: millions * M, bid: millions * M };
};
const section = (level, params) => {
    // Exactly what the item tooltip, the redraw and the calculator pass
    return buildEnhancementTooltipHTML(calculateEnhancementPath(GEMINI, level, params, { priceContext: 'ask' }));
};
const line = (html) => html.match(/<div class="mwi-enhanced-base-craft"[^>]*>([^<]*)</)?.[1] ?? null;

beforeEach(() => {
    globalThis.math = mathjs;
    Object.assign(state, { books: {}, custom: {}, ironCow: false, tailoring: 125 });
    const chrono = { 0: 5.56, 2: 7.5, 5: 7, 6: 12, 7: 12.5, 8: 22, 10: 41.6, 11: 81, 12: 108, 13: 240, 14: 368 };
    for (const [level, millions] of Object.entries(chrono)) ask(CHRONO, Number(level), millions);
    for (const [level, millions] of Object.entries({ 0: 215.2, 5: 290, 7: 336, 10: 550 }))
        ask(GEMINI, Number(level), millions);
    ask(SIGIL, 0, 20.24);
    ask(RADIANT, 0, 0.54);
    ask(ESSENCE, 0, 1);
    state.gameData = {
        itemDetailMap: {
            [GEMINI]: {
                name: 'Gemini Gloves',
                isTradable: true,
                itemLevel: 90,
                enhancementCosts: [{ itemHrid: ESSENCE, count: 1 }],
            },
            [CHRONO]: { name: 'Chrono Gloves', isTradable: true, itemLevel: 80 },
            [SIGIL]: { name: 'Gemini Sigil' },
            [RADIANT]: { name: 'Radiant Gloves' },
            [ESSENCE]: { name: 'Essence' },
        },
        actionDetailMap: {
            [RECIPE]: {
                hrid: RECIPE,
                type: '/action_types/tailoring',
                levelRequirement: { skillHrid: '/skills/tailoring', level: 100 },
                upgradeItemHrid: CHRONO,
                retainAllEnhancement: false,
                inputItems: [
                    { itemHrid: SIGIL, count: 10 },
                    { itemHrid: RADIANT, count: 30 },
                ],
                outputItems: [{ itemHrid: GEMINI, count: 1 }],
            },
        },
    };
});

describe('the craft from an enhanced base', () => {
    test('a weak bench: the +10 base undercuts enhancing from +0, and says it is always +7', () => {
        expect(line(section(7, bench(60)))).toBe('Craft from Chrono Gloves +10: 260.20M, always +7');
    });

    test('a bench that makes it cheaper than any enhanced base shows nothing', () => {
        ask(ESSENCE, 0, 0.0001);
        ask(GEMINI, 0, 200);
        expect(line(section(7, bench(140)))).toBeNull();
    });

    test('it never beats less than its own total, the base item included', () => {
        const found = enhancedBaseCraft(GEMINI, 7, bench(60), Infinity);
        expect(found).toMatchObject({ baseLevel: 10, cost: 260.2 * M });
        expect(enhancedBaseCraft(GEMINI, 7, bench(60), 260.2 * M)?.baseLevel).not.toBe(10);
    });

    test('a landing below the target is priced on the same bench as the section', () => {
        // Nothing lists +10 and up: every landing is short of +7
        for (const level of [10, 11, 12, 13, 14]) delete state.books[`${CHRONO}:${level}`];
        const strong = enhancedBaseCraft(GEMINI, 7, bench(140), Infinity);
        const weak = enhancedBaseCraft(GEMINI, 7, bench(60), Infinity);
        expect(strong.finish).toBeGreaterThan(0);
        expect(weak.cost).toBeGreaterThan(strong.cost);
        // An unpriced enhancing material leaves nothing to say, not a free finish
        delete state.books[`${ESSENCE}:0`];
        expect(enhancedBaseCraft(GEMINI, 7, bench(60), Infinity)).toBeNull();
    });

    test('a moved +10 price is read at once', () => {
        section(7, bench(60));
        ask(CHRONO, 10, 30);
        expect(line(section(7, bench(60)))).toBe('Craft from Chrono Gloves +10: 248.60M, always +7');
    });

    test.each([
        ['no recipe', () => (state.gameData.actionDetailMap = {})],
        ['a recipe that keeps every level', () => (state.gameData.actionDetailMap[RECIPE].retainAllEnhancement = true)],
        ['a recipe with no base', () => delete state.gameData.actionDetailMap[RECIPE].upgradeItemHrid],
        ['an unpriced input', () => delete state.books[`${SIGIL}:0`]],
        ['a craft level too low', () => (state.tailoring = 50)],
        ['Iron Cow', () => (state.ironCow = true)],
    ])('nothing for %s', (_label, setup) => {
        setup();
        expect(enhancedBaseCraft(GEMINI, 7, bench(60), Infinity)).toBeNull();
    });

    test('a lone bid on the base is not a price, and a custom price is', () => {
        state.books[`${CHRONO}:10`] = { bid: 1 };
        expect(enhancedBaseCraft(GEMINI, 7, bench(60), Infinity)?.baseLevel).not.toBe(10);
        state.custom[`${CHRONO}:10:buy`] = 20 * M;
        expect(enhancedBaseCraft(GEMINI, 7, bench(60), Infinity)).toMatchObject({ baseLevel: 10, cost: 238.6 * M });
    });
});
