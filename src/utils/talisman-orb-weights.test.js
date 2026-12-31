import { describe, test, expect, vi, beforeEach } from 'vitest';
import { ORB_ITEMS, TALISMAN_INFO } from '../__fixtures__/talisman-reroll.js';

const game = vi.hoisted(() => ({ actions: {}, inputPrices: {}, artisan: 0, skills: [] }));

vi.mock('../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ actionDetailMap: game.actions }), getSkills: () => game.skills },
}));
// Recipe inputs are read like the orbs: a market quote, where only a live listing ('book') or an override counts
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid) => {
        const price = game.inputPrices[hrid];
        if (price === undefined) return { price: null, source: null };
        const source = price.source ?? (price.estimated ? 'estimate' : 'book');
        return { price: price.value ?? price, source };
    },
}));
vi.mock('./material-calculator.js', () => ({ calculateArtisanBonus: () => game.artisan }));

const { corePrices, orbWeights, coinCost, roundWeights } = await import('./talisman-orb-weights.js');
const { orbRecipeCost } = await import('./talisman-orb-recipe-cost.js');

const RESHAPING = '/items/reshaping_orb';
const ORBS = Object.keys(ORB_ITEMS);

// The real action, as the test server sends it
const RESHAPING_ACTION = {
    hrid: '/actions/crafting/reshaping_orb',
    function: '/action_functions/production',
    type: '/action_types/crafting',
    category: '/action_categories/crafting/talisman',
    levelRequirement: { skillHrid: '/skills/crafting', level: 100 },
    baseTimeCost: 30000000000,
    upgradeItemHrid: '',
    inputItems: [
        { itemHrid: '/items/ancient_lumber', count: 20 },
        { itemHrid: '/items/dragon_leather', count: 20 },
    ],
    outputItems: [{ itemHrid: RESHAPING, count: 1 }],
};

/** Market quotes: every orb in `listed` is priced 1000 on the book, the rest have no listing */
const market =
    (listed, source = 'book') =>
    (hrid) =>
        listed.includes(hrid) ? { price: 1000, source } : { price: null, source: null };

beforeEach(() => {
    game.actions = { [RESHAPING_ACTION.hrid]: structuredClone(RESHAPING_ACTION) };
    game.inputPrices = { '/items/ancient_lumber': 10, '/items/dragon_leather': 40 };
    game.artisan = 0;
    game.skills = [{ skillHrid: '/skills/crafting', level: 100 }];
});

describe('orb recipe cost', () => {
    test('prices every input, no partial sum', () => {
        expect(orbRecipeCost(RESHAPING)).toBe(20 * 10 + 20 * 40);
        delete game.inputPrices['/items/dragon_leather'];
        expect(orbRecipeCost(RESHAPING)).toBeNull();
    });

    test('an input valued off-market (vendor or coinify, as an Iron Cow values it) is not priced', () => {
        game.inputPrices['/items/dragon_leather'] = { value: 40, source: 'vendor' };
        expect(orbRecipeCost(RESHAPING)).toBeNull();
        game.inputPrices['/items/dragon_leather'] = { value: 40, source: 'custom' };
        expect(orbRecipeCost(RESHAPING)).toBe(20 * 10 + 20 * 40);
    });

    test('an estimated or zero input price is not a price', () => {
        game.inputPrices['/items/dragon_leather'] = { value: 40, estimated: true };
        expect(orbRecipeCost(RESHAPING)).toBeNull();
        game.inputPrices['/items/dragon_leather'] = 0;
        expect(orbRecipeCost(RESHAPING)).toBeNull();
    });

    test('divides by the output count', () => {
        game.actions[RESHAPING_ACTION.hrid].outputItems = [{ itemHrid: RESHAPING, count: 2 }];
        expect(orbRecipeCost(RESHAPING)).toBe(500);
    });

    test('artisan tea reduces inputs and a coin input', () => {
        game.artisan = 0.1;
        game.actions[RESHAPING_ACTION.hrid].inputItems.push({ itemHrid: '/items/coin', count: 1000 });
        expect(orbRecipeCost(RESHAPING)).toBeCloseTo((200 + 800 + 1000) * 0.9);
    });

    test('an upgrade base is added whole, and an unpriced one blocks the price', () => {
        game.actions[RESHAPING_ACTION.hrid].upgradeItemHrid = '/items/base';
        expect(orbRecipeCost(RESHAPING)).toBeNull();
        game.inputPrices['/items/base'] = 500;
        expect(orbRecipeCost(RESHAPING)).toBe(1000 + 500);
    });

    test('no recipe, no action map, or an empty recipe: null', () => {
        expect(orbRecipeCost('/items/focus_orb')).toBeNull();
        game.actions = {};
        expect(orbRecipeCost(RESHAPING)).toBeNull();
        game.actions = { a: { inputItems: [], outputItems: [{ itemHrid: RESHAPING, count: 1 }] } };
        expect(orbRecipeCost(RESHAPING)).toBeNull();
    });

    test('an input that is itself an orb uses its market price only, never its recipe', () => {
        const orbHrids = new Set(ORBS);
        game.actions['/actions/crafting/focus_orb'] = {
            inputItems: [{ itemHrid: '/items/ancient_lumber', count: 1 }],
            outputItems: [{ itemHrid: '/items/focus_orb', count: 1 }],
        };
        game.actions[RESHAPING_ACTION.hrid].inputItems = [{ itemHrid: '/items/focus_orb', count: 2 }];
        expect(orbRecipeCost(RESHAPING, { orbHrids, priceOrb: () => null })).toBeNull();
        expect(orbRecipeCost(RESHAPING, { orbHrids, priceOrb: () => 300 })).toBe(600);
    });
});

describe('orb weights with recipe pricing', () => {
    const others = ORBS.filter((hrid) => hrid !== RESHAPING);

    test('all seven on the market: market scale, nothing crafted', () => {
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS));
        expect(result.scale).toBe('market');
        expect(result.crafted).toEqual([]);
    });

    test('six on the market, one with a priced recipe: coin scale with that orb marked crafted', () => {
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(others));
        expect(result.scale).toBe('market');
        expect(result.crafted).toEqual([RESHAPING]);
        expect(result.prices[RESHAPING]).toBe(1000);
        expect(result.weights[RESHAPING]).toBe(1000);
        const counts = { [RESHAPING]: 2, '/items/binding_orb': 1 };
        expect(coinCost(counts, result.prices)).toBe(3000);
    });

    test('a custom price beats the recipe', () => {
        game.inputPrices = { '/items/ancient_lumber': 1, '/items/dragon_leather': 1 };
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS, 'custom'));
        expect(result.prices[RESHAPING]).toBe(1000);
        expect(result.crafted).toEqual([]);
    });

    test('a recipe cheaper than the listing wins, and a dearer or equal one does not', () => {
        game.inputPrices = { '/items/ancient_lumber': 1, '/items/dragon_leather': 1 };
        const cheap = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS));
        expect(cheap.prices[RESHAPING]).toBe(40);
        expect(cheap.crafted).toEqual([RESHAPING]);
        for (const leather of [40, 50]) {
            game.inputPrices = { '/items/ancient_lumber': 10, '/items/dragon_leather': leather };
            const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS));
            expect(result.prices[RESHAPING]).toBe(1000);
            expect(result.crafted).toEqual([]);
        }
    });

    test('crafting does not undercut a listing below the recipe level, or before the skills load', () => {
        game.inputPrices = { '/items/ancient_lumber': 1, '/items/dragon_leather': 1 };
        for (const skills of [[{ skillHrid: '/skills/crafting', level: 99 }], []]) {
            game.skills = skills;
            const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS));
            expect(result.prices[RESHAPING]).toBe(1000);
            expect(result.crafted).toEqual([]);
        }
    });

    test('a cheaper recipe is dropped for the listing when the coin scale cannot be completed', () => {
        game.inputPrices = { '/items/ancient_lumber': 1, '/items/dragon_leather': 1 };
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS.filter((h) => h !== '/items/focus_orb')));
        expect(result.scale).toBe('itemValue');
        expect(result.prices[RESHAPING]).toBe(1000);
        expect(result.crafted).toEqual([]);
    });

    test('a recipe with an unpriced input falls back to item value for all, with no crafted price kept', () => {
        delete game.inputPrices['/items/dragon_leather'];
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(others));
        expect(result.scale).toBe('itemValue');
        expect(result.crafted).toEqual([]);
        expect(result.prices[RESHAPING]).toBeUndefined();
        expect(coinCost({ [RESHAPING]: 1 }, result.prices)).toBeNull();
    });

    test('a recipe cannot complete the scale while another orb has neither listing nor recipe', () => {
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(others.slice(1)));
        expect(result.scale).toBe('itemValue');
        expect(result.crafted).toEqual([]);
        expect(result.prices[RESHAPING]).toBeUndefined();
    });

    test('no recipes anywhere: behavior is unchanged from before recipe pricing', () => {
        game.actions = {};
        const all = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS));
        expect(all).toMatchObject({ scale: 'market', crafted: [] });
        const partial = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(others));
        expect(partial.scale).toBe('itemValue');
        expect(partial.weights[RESHAPING]).toBe(ORB_ITEMS[RESHAPING].sellPrice);
        expect(partial.prices[RESHAPING]).toBeUndefined();
        expect(orbWeights(TALISMAN_INFO, {}, market([])).scale).toBe('count');
    });

    // As the test server sends them since 2026-12-18 (inputs cut to one priced each)
    const upgradeRecipe = (name, input, count) => ({
        hrid: `/actions/crafting/${name}`,
        upgradeItemHrid: RESHAPING,
        inputItems: [{ itemHrid: input, count }],
        outputItems: [{ itemHrid: `/items/${name}`, count: 1 }],
    });

    test('an orb upgraded from an unlisted Reshaping Orb is priced through that orb’s own recipe', () => {
        const unlisted = [RESHAPING, '/items/focus_orb', '/items/binding_orb'];
        game.actions['/actions/crafting/focus_orb'] = upgradeRecipe('focus_orb', '/items/power_rune', 10);
        game.actions['/actions/crafting/binding_orb'] = upgradeRecipe('binding_orb', '/items/power_rune', 50);
        game.inputPrices['/items/power_rune'] = 7;
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS.filter((hrid) => !unlisted.includes(hrid))));
        expect(result.scale).toBe('market');
        expect([...result.crafted].sort()).toEqual([...unlisted].sort());
        expect(result.prices[RESHAPING]).toBe(1000);
        expect(result.prices['/items/focus_orb']).toBe(1000 + 10 * 7);
        expect(result.prices['/items/binding_orb']).toBe(1000 + 50 * 7);
    });

    test('the base of an orb is the cheaper of a listed Reshaping Orb and its recipe', () => {
        game.inputPrices = { '/items/ancient_lumber': 10, '/items/dragon_leather': 90, '/items/power_rune': 7 };
        game.actions['/actions/crafting/focus_orb'] = upgradeRecipe('focus_orb', '/items/power_rune', 10);
        const listed = ORBS.filter((hrid) => hrid !== '/items/focus_orb');
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(listed));
        expect(result.prices['/items/focus_orb']).toBe(1000 + 70);
        expect(result.crafted).toEqual(['/items/focus_orb']);
        game.inputPrices['/items/dragon_leather'] = 1;
        const crafted = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(listed));
        expect(crafted.prices[RESHAPING]).toBe(220);
        expect(crafted.prices['/items/focus_orb']).toBe(220 + 70);
        expect([...crafted.crafted].sort()).toEqual(['/items/focus_orb', RESHAPING].sort());
    });

    test('an unpriced Reshaping Orb recipe leaves the orbs made from it unpriced too', () => {
        delete game.inputPrices['/items/dragon_leather'];
        game.inputPrices['/items/power_rune'] = 7;
        game.actions['/actions/crafting/focus_orb'] = upgradeRecipe('focus_orb', '/items/power_rune', 10);
        const listed = ORBS.filter((hrid) => hrid !== '/items/focus_orb' && hrid !== RESHAPING);
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(listed));
        expect(result.scale).toBe('itemValue');
        expect(result.crafted).toEqual([]);
        expect(result.prices['/items/focus_orb']).toBeUndefined();
    });

    test('two orbs whose recipes need each other end unpriced instead of looping', () => {
        game.inputPrices['/items/power_rune'] = 7;
        game.actions['/actions/crafting/focus_orb'] = upgradeRecipe('focus_orb', '/items/power_rune', 10);
        game.actions[RESHAPING_ACTION.hrid].upgradeItemHrid = '/items/focus_orb';
        const listed = ORBS.filter((hrid) => hrid !== '/items/focus_orb' && hrid !== RESHAPING);
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(listed));
        expect(result.scale).toBe('itemValue');
        expect(result.crafted).toEqual([]);
    });

    test('a recipe price change moves the weights the solve cache is keyed on', () => {
        const before = roundWeights(orbWeights(TALISMAN_INFO, ORB_ITEMS, market(others)).weights);
        game.inputPrices['/items/dragon_leather'] = 400;
        const after = roundWeights(orbWeights(TALISMAN_INFO, ORB_ITEMS, market(others)).weights);
        expect(after[RESHAPING]).not.toBe(before[RESHAPING]);
    });

    // A buy quote under the player's Buy: Bid setting, with the sell offer beside it
    const BINDING = '/items/binding_orb';
    const book = (quotes) => (hrid, options) => {
        const { bid = 1000, ask = 1000, source = 'book' } = quotes[hrid] || {};
        const price = options.mode === 'ask' ? ask : bid;
        return price === null ? { price: null, source: null } : { price, source };
    };

    test.each([
        ['a lowball bid gives way to the sell offer', { bid: 67, ask: 1992 }, 0, 100, 1992, [], []],
        ['a lowball bid gives way to crafting when that is cheaper', { bid: 67, ask: 1992 }, 6, 100, 1300, ['c'], []],
        ['a lowball bid without the level: the sell offer', { bid: 67, ask: 1992 }, 6, 99, 1992, [], []],
        ['a lowball bid and no sell offer: crafting', { bid: 67, ask: null }, 6, 99, 1300, ['c'], []],
        ['a fair bid stands, marked as under the sell offer', { bid: 1000, ask: 1992 }, 0, 100, 1000, [], ['b']],
        ['a fair bid beside an absurd sell offer stands', { bid: 1000, ask: 40000 }, 6, 99, 1000, [], ['b']],
        ['no bid at all: the sell offer', { bid: null, ask: 1992 }, 0, 100, 1992, [], []],
        ['the own price is never refused', { bid: 67, ask: 67, source: 'custom' }, 6, 100, 67, [], []],
    ])('%s', (_, quote, rune, level, price, crafted, belowAsk) => {
        game.skills = [{ skillHrid: '/skills/crafting', level }];
        const recipe = { ...upgradeRecipe('binding_orb', '/items/power_rune', 50) };
        recipe.levelRequirement = { skillHrid: '/skills/crafting', level: 100 };
        if (rune) game.actions['/actions/crafting/binding_orb'] = recipe;
        game.inputPrices['/items/power_rune'] = rune;
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, book({ [BINDING]: quote }));
        expect(result.scale).toBe('market');
        expect(result.prices[BINDING]).toBe(price);
        expect(result.crafted).toEqual(crafted.map(() => BINDING));
        expect(result.belowAsk).toEqual(belowAsk.map(() => BINDING));
    });

    test('an ingredient nobody sells counts at its usual price, only for an orb with no other price', () => {
        game.inputPrices['/items/dragon_leather'] = { value: 40, source: 'value' };
        const result = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(others));
        expect(result).toMatchObject({ scale: 'market', crafted: [RESHAPING], estimated: [RESHAPING] });
        expect(result.prices[RESHAPING]).toBe(1000);
        game.inputPrices['/items/ancient_lumber'] = 1;
        const listed = orbWeights(TALISMAN_INFO, ORB_ITEMS, market(ORBS));
        expect(listed).toMatchObject({ crafted: [], estimated: [] });
    });

    test('an unlisted core is priced by its recipe, through the core below it', () => {
        const core = (name, up) => ({
            upgradeItemHrid: up,
            inputItems: [{ itemHrid: '/items/ancient_lumber', count: 200 }],
            outputItems: [{ itemHrid: `/items/${name}_talisman_core`, count: 1 }],
        });
        game.actions.a = core('basic', '');
        game.actions.b = core('advanced', '/items/basic_talisman_core');
        const cores = corePrices(TALISMAN_INFO, market([]));
        expect(cores.prices).toEqual({ '/items/basic_talisman_core': 2000, '/items/advanced_talisman_core': 4000 });
    });
});
