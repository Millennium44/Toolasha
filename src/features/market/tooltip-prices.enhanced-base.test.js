/** @vitest-environment happy-dom */
/**
 * The "Craft from <base> +N" line, through the item tooltip itself: the tooltip that opens over Gemini Gloves +7,
 * the real enhancement section and the real Markov solve. Only the market, the character and the bench are given.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as mathjs from 'mathjs';

const GEMINI = '/items/gemini_gloves';
const CHRONO = '/items/chrono_gloves';
const SIGIL = '/items/gemini_sigil';
const RADIANT = '/items/radiant_gloves';
const ESSENCE = '/items/essence';
const RECIPE = '/actions/tailoring/gemini_gloves';
const M = 1_000_000;

const state = vi.hoisted(() => ({
    onTooltip: null,
    bench: null,
    books: {},
    custom: {},
    ironCow: false,
    tailoring: 125,
    recipe: {},
    gameData: null,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getAchievementBuffFlatBoost: () => 0,
        getSkills: () => [{ skillHrid: '/skills/tailoring', level: state.tailoring }],
        characterData: null,
        getItemDetails: (hrid) => state.gameData.itemDetailMap[hrid] ?? null,
        getInventory: () => [],
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            state.onTooltip = callback;
            return () => {};
        },
    },
}));
vi.mock('../enhancement/enhancement-params-source.js', async (importOriginal) => ({
    ...(await importOriginal()),
    enhancementParamsFor: () => state.bench,
}));
vi.mock('../../core/config.js', () => ({
    default: {
        isFeatureEnabled: () => false,
        getSetting: (id) => id === 'itemTooltip_enhancementPath',
        onSettingChange: () => () => {},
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
        off: () => {},
        isLoaded: () => true,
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
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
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
vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => state.ironCow,
    getIronCowValuationMode: () => 'market',
}));
vi.mock('../../utils/tea-parser.js', async (importOriginal) => ({
    ...(await importOriginal()),
    parseArtisanBonus: () => 0,
    getDrinkConcentration: () => 0,
    parseTeaSkillLevelBonus: () => 0,
    parseActionLevelBonus: () => 0,
}));
vi.mock('../settings/custom-price-overrides.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getCustomPriceVersion: () => 0,
    getCustomPrice: (hrid, level = 0, side = 'sell') => state.custom[`${hrid}:${level}:${side}`] ?? null,
}));
vi.mock('../../utils/game-lookups.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getShopCoinCost: () => 0,
    getShopCoinOnlyCost: () => 0,
}));

const { default: tooltipPrices } = await import('./tooltip-prices.js');
const { default: tooltipObserver } = await import('../../core/tooltip-observer.js');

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
/** Hover Gemini Gloves +7: the text of the section and of its craft line */
const hover = async () => {
    const popper = document.createElement('div');
    popper.className = 'MuiTooltip-popper';
    popper.innerHTML =
        '<div class="MuiTooltip-tooltip"><div class="ItemTooltipText_itemTooltipText__x">' +
        '<div class="ItemTooltipText_name__2JAHA"><span>Gemini Gloves</span><span>+7</span></div></div></div>';
    document.body.replaceChildren(popper);
    state.onTooltip(popper);
    await vi.waitFor(() => expect(popper.querySelector('.market-enhancement-injected')).not.toBeNull());
    const craft = popper.querySelector('.mwi-enhanced-base-craft');
    return {
        section: popper.querySelector('.market-enhancement-injected').textContent.replace(/\s+/g, ' '),
        craft: craft?.textContent ?? null,
        title: craft?.title ?? null,
    };
};

beforeEach(async () => {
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
    // The craft's other inputs come to 220.9M
    ask(SIGIL, 0, 20.47);
    ask(RADIANT, 0, 0.54);
    delete state.books[`${GEMINI}:0`];
    state.bench = bench(115);
    // Enhancing the crafted +0 comes to 242.3M all in, the live figure
    ask(ESSENCE, 0, 0.02052);
    document.body.innerHTML = '';
    await tooltipPrices.initialize();
});

afterEach(() => {
    tooltipPrices.disable();
    tooltipObserver.disable();
});

describe('hovering Gemini Gloves +7', () => {
    test('at the live +10 Chrono price the craft is dearer, and no line is drawn', async () => {
        const { section, craft } = await hover();
        expect(section).toContain('242.29M');
        expect(craft).toBeNull();
    });

    test('a +10 Chrono cheap enough draws the line with its pieces', async () => {
        ask(CHRONO, 10, 20);
        const { craft, title } = await hover();
        expect(craft).toBe('Craft from Chrono Gloves +10: 240.90M, always +7');
        expect(title).toBe(
            '+10 base 20.00M, other inputs 220.90M, expected enhancing 0. If it lands on the lowest level: 240.90M'
        );
    });

    test('it wins below 21.4M, which is 242.3M less the 220.9M of other inputs', async () => {
        ask(CHRONO, 10, 21.3);
        expect((await hover()).craft).toBe('Craft from Chrono Gloves +10: 242.20M, always +7');
        ask(CHRONO, 10, 21.5);
        expect((await hover()).craft).toBeNull();
    });
});
