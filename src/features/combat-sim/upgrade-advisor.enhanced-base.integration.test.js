/**
 * An enhanced target crafted from an enhanced copy of its base: the shared Craft route in the upgrade advisor.
 *
 * The recipe keeps 70% of the base's level, so Gemini Gloves +7 come from Chrono Gloves +10 with no enhancing.
 * Prices are the live asks of 2026-12-26.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import * as mathjs from 'mathjs';

const GEMINI = '/items/gemini_gloves';
const CHRONO = '/items/chrono_gloves';
const SIGIL = '/items/gemini_sigil';
const RADIANT = '/items/radiant_gloves';
const STAR = '/items/gemini_gloves_refined';
const SHARD = '/items/gemini_refinement_shard';
const OLD = '/items/old_gloves';
const RECIPE = '/actions/tailoring/gemini_gloves';
const CHAR = 161296;
const M = 1_000_000;

const state = vi.hoisted(() => ({
    books: {},
    inventory: [],
    custom: {},
    preference: 'auto',
    compareRoutes: true,
    ironCow: false,
    /** The side the profit mode buys on */
    buySide: 'ask',
    tailoring: 125,
    favorites: new Set(),
    locked: new Set(),
    reserved: {},
    reservedBy: 'planner',
    recipes: null,
    /** What the bench charges to take an item from one level to another; null when it cannot be quoted */
    finish: () => null,
}));

const gloves = (hrid, name) => ({
    hrid,
    name,
    isTradable: true,
    itemLevel: 90,
    equipmentDetail: { type: '/equipment_types/hands' },
});
const ITEM_DETAIL_MAP = {
    [GEMINI]: gloves(GEMINI, 'Gemini Gloves'),
    [CHRONO]: gloves(CHRONO, 'Chrono Gloves'),
    [STAR]: gloves(STAR, 'Gemini Gloves (Refined)'),
    [OLD]: gloves(OLD, 'Old Gloves'),
    [SIGIL]: { hrid: SIGIL, name: 'Gemini Sigil', isTradable: true },
    [RADIANT]: gloves(RADIANT, 'Radiant Gloves'),
    [SHARD]: { hrid: SHARD, name: 'Shard', isTradable: true },
};
const tailoring = (hrid, output, extra) => ({
    hrid,
    type: '/action_types/tailoring',
    levelRequirement: { skillHrid: '/skills/tailoring', level: 100 },
    retainAllEnhancement: false,
    outputItems: [{ itemHrid: output, count: 1 }],
    ...extra,
});
const RECIPES = {
    [RECIPE]: tailoring(RECIPE, GEMINI, {
        upgradeItemHrid: CHRONO,
        inputItems: [
            { itemHrid: SIGIL, count: 10 },
            { itemHrid: RADIANT, count: 30 },
        ],
    }),
    // The base is a crafted item itself
    '/actions/tailoring/chrono_gloves': tailoring('/actions/tailoring/chrono_gloves', CHRONO, {
        upgradeItemHrid: OLD,
        inputItems: [{ itemHrid: SIGIL, count: 1 }],
    }),
    '/actions/tailoring/gemini_gloves_refined': tailoring('/actions/tailoring/gemini_gloves_refined', STAR, {
        upgradeItemHrid: GEMINI,
        retainAllEnhancement: true,
        inputItems: [{ itemHrid: SHARD, count: 10 }],
    }),
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.inventory,
        getInitClientData: () => ({ itemDetailMap: ITEM_DETAIL_MAP, actionDetailMap: state.recipes }),
        getCurrentCharacterId: () => CHAR,
        getGuildBuildingLevel: () => 0,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getBuffStateVersion: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getSkills: () => [{ skillHrid: '/skills/tailoring', level: state.tailoring }],
        isItemFavorite: (hrid, level) => state.favorites.has(`${hrid}:${level}`),
        isItemLocked: (hrid, level) => state.locked.has(`${hrid}:${level}`),
        characterData: { characterAbilities: [] },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        isFeatureEnabled: () => false,
        getSetting: () => false,
        getSettingValue: (key, fallback) =>
            key === 'upgradeAdvisor_compareRoutes'
                ? state.compareRoutes
                : key === 'equipmentWatch_routePreference'
                  ? state.preference
                  : fallback,
    },
}));
vi.mock('../../utils/inventory-reservations.js', async (importOriginal) => ({
    ...(await importOriginal()),
    reservedElsewhere: (hrid, level = 0, { excludeOwner } = {}) =>
        [excludeOwner].flat().includes(state.reservedBy) ? 0 : state.reserved[`${hrid}:${level}`] || 0,
}));
vi.mock('../../api/marketplace.js', () => ({ default: { on: () => {}, getPrice: () => null } }));
vi.mock('../../utils/action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => state.ironCow,
    cannotBuy: () => state.ironCow,
    getIronCowValuationMode: () => 'market',
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: (hrid, level = 0, side = 'sell') => state.custom[`${hrid}:${level}:${side}`] ?? null,
    getCustomPriceVersion: () => 0,
}));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinCost: () => 0,
    getShopCoinOnlyCost: () => 0,
}));
vi.mock('../../utils/market-data.js', () => {
    const reconciled = (hrid, level = 0) => {
        const book = state.books[`${hrid}:${level}`];
        if (!book) return null;
        const ask = book.ask > 0 ? book.ask : book.bid > 0 ? book.bid : null;
        return ask === null ? null : { ask, bid: book.bid > 0 ? book.bid : ask };
    };
    const modeOf = (context, side) => {
        if (context !== 'profit') return 'ask';
        return side === 'sell' ? 'bid' : state.buySide;
    };
    return {
        onProfitPriceInputsChange: () => {},
        getPricingMode: modeOf,
        getItemPriceInfo: (hrid, { mode, context, side = 'sell', enhancementLevel = 0 } = {}) => {
            const book = reconciled(hrid, enhancementLevel);
            if (!book) return { price: null, source: null, estimated: false };
            const picked = mode || modeOf(context, side);
            return { price: picked === 'bid' ? book.bid : book.ask, source: 'book', estimated: false };
        },
        getItemPrices: (hrid, level = 0) => {
            const book = state.books[`${hrid}:${level}`];
            return book ? { ask: book.ask ?? null, bid: book.bid ?? null } : null;
        },
        getItemPrice: (hrid, { mode = 'ask' } = {}) => reconciled(hrid)?.[mode] || 0,
    };
});
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 0,
    applyGuildBuffLevel: () => [],
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('../combat/labyrinth-clear-rate.js', () => ({ default: {} }));
vi.mock('./labyrinth-level-finder.js', () => ({ findMaxLabyrinthLevel: vi.fn(), defaultThreshold: () => 0.7 }));
vi.mock('../../utils/tester-shop.js', () => ({ testerShopEnabled: () => false, testerGearPrice: () => null }));
// The sweep's own arithmetic has its suite; here each test states what its bench charges
vi.mock('./direct-enhancement-cost.js', () => ({
    calculateDirectEnhancementCost: (hrid, from, to) => state.finish(hrid, from, to),
    enhancementSweepParams: () => ({
        teas: { blessed: false },
        blessedTeaBonus: 0,
    }),
}));
vi.mock('../enhancement/enhancement-params-source.js', () => ({
    describeEnhancementSource: () => ({ detail: '' }),
    buildSourceChipHTML: () => '',
    enhancementParamsFor: () => ({}),
    sectionAttributes: () => '',
    toggleProRates: () => {},
    SECTION_ATTR: 'data-x',
    SOURCE_CHIP_CLASS: 'x',
}));
vi.mock('./skilling-sim-helpers.js', () => ({ buildOverridesForSkill: vi.fn() }));
vi.mock('../../utils/tea-parser.js', () => ({
    parseArtisanBonus: () => 0,
    getDrinkConcentration: () => 0,
    parseTeaSkillLevelBonus: () => 0,
    parseActionLevelBonus: () => 0,
    parseActionLevelBonusBreakdown: () => [],
}));

const { calculateUpgradeCost, explainUpgradeCost } = await import('./upgrade-advisor.js');
const { sharedRouteText } = await import('./cost-basis-text.js');

const gameData = () => ({ itemDetailMap: ITEM_DETAIL_MAP, actionDetailMap: state.recipes });
const target = (level, extra = {}) => ({
    type: 'equipment',
    upgradeHrid: GEMINI,
    upgradeLevel: level,
    removedItems: [],
    ...extra,
});
const bag = (hrid, level, count = 1, at = 'inventory') => ({
    itemHrid: hrid,
    enhancementLevel: level,
    count,
    itemLocationHrid: `/item_locations/${at}`,
});
const ask = (hrid, level, millions) => {
    state.books[`${hrid}:${level}`] = { ask: millions * M, bid: millions * M };
};

/** To +7 from each level: +0 and +3 are measured on a level 115 bench, the rest is filled in between */
const STRONG = [20.5, 20.4, 20.2, 20.0, 19, 17, 13].map((cost) => cost * M);
const bench = (costs) => (hrid, from, to) => (hrid === GEMINI && to === 7 ? (costs[from] ?? null) : 999 * M);
/** A bench on which the same runs cost ten times as much */
const WEAK = STRONG.map((cost) => cost * 10);
const INPUTS = 218.6 * M;

const both = (candidate) => {
    const cost = calculateUpgradeCost(candidate, gameData());
    const detail = explainUpgradeCost(candidate, gameData());
    expect(detail.net).toBe(cost);
    return { cost, detail, craft: detail.acquisitionComparison?.routes?.find((route) => route.id === 'craft') };
};

beforeEach(() => {
    globalThis.math = mathjs;
    Object.assign(state, {
        books: {},
        inventory: [],
        custom: {},
        preference: 'auto',
        compareRoutes: true,
        ironCow: false,
        buySide: 'ask',
        tailoring: 125,
        favorites: new Set(),
        locked: new Set(),
        reserved: {},
        reservedBy: 'planner',
        recipes: { ...RECIPES },
        finish: bench(WEAK),
    });
    const chrono = { 0: 5.56, 2: 7.5, 5: 7, 6: 12, 7: 12.5, 8: 22, 10: 41.6, 11: 81, 12: 108, 13: 240, 14: 368 };
    for (const [level, millions] of Object.entries(chrono)) ask(CHRONO, Number(level), millions);
    for (const [level, millions] of Object.entries({ 0: 215.2, 5: 290, 7: 336, 10: 550 }))
        ask(GEMINI, Number(level), millions);
    ask(SIGIL, 0, 20.24);
    ask(RADIANT, 0, 0.54);
});

describe('Gemini Gloves +7', () => {
    test('on a weak bench the +10 base wins: always +7, no enhancing', () => {
        const { cost, detail } = both(target(7));
        expect(cost).toBeCloseTo(INPUTS + 41.6 * M, 0);
        expect(detail.sharedRoute).toMatchObject({
            applied: true,
            route: 'craft',
            craftBase: { name: 'Chrono Gloves', level: 10, owned: false, odds: 'always +7', finish: 0 },
        });
        expect(sharedRouteText(detail)).toBe(
            "Priced by Craft, the cheapest usable route compared: 260.2M, 75.8M below the advisor's own quote. " +
                'Craft from Chrono Gloves +10, always +7. ' +
                'That is the Chrono Gloves +10 for 41.6M, 218.6M of other materials.'
        );
    });

    test('on a level 115 bench with no +0 pair listed, the plain base and an enhance win', () => {
        state.finish = bench(STRONG);
        delete state.books[`${GEMINI}:0`];
        const { cost, detail } = both(target(7));
        expect(cost).toBeCloseTo(INPUTS + (5.56 + 20.5) * M, 0);
        expect(detail.sharedRoute.craftBase).toMatchObject({ level: 0, finish: 20.5 * M });
        expect(sharedRouteText(detail)).toContain(
            'Craft from Chrono Gloves +0, then enhance from +0. ' +
                'That is the Chrono Gloves +0 for 5.6M, 218.6M of other materials, about 20.5M of enhancing. ' +
                'The shopping list leaves out the enhancing.'
        );
    });

    test('a fractional landing charges the enhance only for the share that needs it', () => {
        ask(CHRONO, 9, 23);
        state.finish = bench(WEAK.map((cost, from) => (from === 6 ? 20 * M : cost)));
        const { cost, detail } = both(target(7));
        // 6.3: 70% +6, 30% +7
        expect(cost).toBeCloseTo(INPUTS + 23 * M + 0.7 * 20 * M, 0);
        expect(detail.sharedRoute.craftBase).toMatchObject({ level: 9, odds: '30% +7, else enhance from +6' });
    });

    test('the shopping buys that base once at its level, and no +0 one', () => {
        const { detail } = both(target(7));
        const { follow } = detail.acquisitionComparison;
        expect(follow.craft).toMatchObject({
            actionHrid: RECIPE,
            upgradeItemLevel: 10,
            upgradeBaseAcquisition: { kind: 'buy', itemHrid: CHRONO, startLevel: 10, targetLevel: 10 },
        });
        expect(follow.craft.bill.filter((line) => line.itemHrid === CHRONO)).toEqual([
            { itemHrid: CHRONO, enhancementLevel: 10, count: 1 },
        ]);
    });

    test('only the +10 ask moving moves the cost', () => {
        both(target(7));
        ask(CHRONO, 10, 50);
        expect(both(target(7)).cost).toBeCloseTo(INPUTS + 50 * M, 0);
        delete state.books[`${CHRONO}:10`];
        expect(both(target(7)).craft.upgradeBaseLevel).not.toBe(10);
    });

    test('a level with only a bid is not for sale', () => {
        state.books[`${CHRONO}:10`] = { bid: 1 };
        expect(both(target(7)).craft.upgradeBaseLevel).not.toBe(10);
    });

    test('a custom price on the +10 base is the price it is bought at', () => {
        state.custom[`${CHRONO}:10:buy`] = 30 * M;
        expect(both(target(7)).cost).toBeCloseTo(INPUTS + 30 * M, 0);
    });

    test('an unpriced input leaves no craft, not a cheap one', () => {
        delete state.books[`${SIGIL}:0`];
        const { cost, craft } = both(target(7));
        expect(cost).toBe(336 * M);
        expect(craft).toBeUndefined();
    });

    test('a bench that cannot be quoted leaves the base that needs none', () => {
        state.finish = () => null;
        expect(both(target(7)).craft.upgradeBaseLevel).toBe(10);
    });

    test('a craft the player cannot start is not used', () => {
        state.tailoring = 50;
        const { cost, detail } = both(target(7));
        expect(cost).toBe(336 * M);
        expect(detail.sharedRoute.applied).toBe(false);
    });

    test('Prefer Buy keeps the purchase', () => {
        state.preference = 'buy';
        expect(both(target(7)).cost).toBe(336 * M);
    });

    test('with the setting off nothing changes', () => {
        state.compareRoutes = false;
        const { cost, detail } = both(target(7));
        expect(cost).toBe(336 * M);
        expect(detail.sharedRoute).toBeUndefined();
    });

    test('without the crafting planner only listed levels count: no crafted +0 base is invented', () => {
        delete state.books[`${CHRONO}:0`];
        state.finish = bench(STRONG);
        const { craft } = both(target(7));
        expect(craft.baseAcquisition).toBe('buy');
        expect(craft.upgradeBaseLevel).toBeGreaterThan(0);
        for (const key of Object.keys(state.books)) if (key.startsWith(CHRONO)) delete state.books[key];
        expect(both(target(7)).craft).toBeUndefined();
    });

    test('an item with no recipe has no craft', () => {
        state.recipes = {};
        expect(both(target(7)).craft).toBeUndefined();
    });
});

describe('what stays as it was', () => {
    test('+0 is crafted from the +0 base, never an enhanced one', () => {
        const { craft } = both(target(0));
        expect(craft.landing).toBeUndefined();
        expect(craft.upgradeBaseLevel).toBe(0);
    });

    test('a recipe that keeps every level still asks for the base at the target level', () => {
        ask(SHARD, 0, 1);
        ask(STAR, 7, 900);
        const { craft, detail } = both(target(7, { upgradeHrid: STAR }));
        expect(craft).toMatchObject({ upgradeBaseLevel: 7 });
        expect(craft.landing).toBeUndefined();
        expect(detail.sharedRoute.craftBase).toBeUndefined();
    });
});

describe('a held enhanced base', () => {
    test('duplicates: one +10 in the bag is spent, at what it would sell for', () => {
        state.inventory = [bag(CHRONO, 10, 2)];
        const { craft, detail } = both(target(7));
        expect(craft).toMatchObject({ baseAcquisition: 'owned', upgradeBaseLevel: 10 });
        expect(craft.consumed).toHaveLength(1);
        expect(craft.forgone).toBeGreaterThan(0);
        expect(detail.acquisitionComparison.follow.craft.upgradeBaseAcquisition).toMatchObject({
            kind: 'owned',
            startLevel: 10,
        });
        expect(sharedRouteText(detail)).toContain('Craft from your Chrono Gloves +10, always +7.');
    });

    test.each([
        ['favorite', () => state.favorites.add(`${CHRONO}:10`)],
        ['locked', () => state.locked.add(`${CHRONO}:10`)],
        ['reserved', () => (state.reserved[`${CHRONO}:10`] = 1)],
        ['worn', () => (state.inventory = [bag(CHRONO, 10, 1, 'hands')])],
    ])('a %s one is never spent', (_label, setup) => {
        state.inventory = [bag(CHRONO, 10)];
        setup();
        expect(both(target(7)).craft?.baseAcquisition).not.toBe('owned');
    });

    test.each([
        ['Missing Materials makes for this craft', 'missingMats'],
        ['its locked Equipment Watch card makes', `equipmentWatch:${GEMINI}::7`],
    ])('the claim %s does not hide the base from it', (_label, owner) => {
        state.inventory = [bag(CHRONO, 10)];
        state.reserved[`${CHRONO}:10`] = 1;
        state.reservedBy = owner;
        expect(both(target(7)).craft.baseAcquisition).toBe('owned');
    });

    test('the worn pair the row replaces: its sale is given up once, not also credited', () => {
        state.inventory = [bag(CHRONO, 10, 1, 'hands')];
        const { cost, detail, craft } = both(
            target(7, { currentHrid: CHRONO, currentLevel: 10, removedItems: undefined })
        );
        expect(craft).toMatchObject({ baseAcquisition: 'owned', upgradeBaseLevel: 10 });
        expect(cost).toBeCloseTo(INPUTS, 0);
        expect(detail.credits).toEqual([]);
        expect(detail.acquisitionComparison.follow.craft.upgradeBaseAcquisition).toMatchObject({
            kind: 'owned',
            sourceLocation: '/item_locations/hands',
        });
    });

    test('a craft its shopping cannot follow gives way to the next route, and the row says so', () => {
        state.inventory = [bag(CHRONO, 10)];
        state.favorites.add(`${CHRONO}:10`);
        const { cost, detail } = both(target(7));
        // The +11 base is the cheapest one no held copy stands in for
        expect(cost).toBeCloseTo(INPUTS + 81 * M, 0);
        expect(detail.sharedRoute.shop.bill).toContainEqual({ itemHrid: CHRONO, enhancementLevel: 11, count: 1 });
        expect(sharedRouteText(detail)).toBe(
            "Priced by Craft, the cheapest usable route compared: 299.6M, 36.4M below the advisor's own quote. " +
                'Craft from Chrono Gloves +11, 30% +7, 70% +8. ' +
                'That is the Chrono Gloves +11 for 81.0M, 218.6M of other materials. ' +
                'Craft from Chrono Gloves +10, always +7: 260.2M, cheaper but not used. ' +
                'A held copy at that level makes its shopping ambiguous.'
        );
    });

    test('Iron Cow: only a held base, never a bought one', () => {
        state.ironCow = true;
        expect(both(target(7)).craft).toBeUndefined();
        state.inventory = [bag(CHRONO, 10)];
        expect(both(target(7)).craft).toMatchObject({ baseAcquisition: 'owned', upgradeBaseLevel: 10 });
    });
});

describe('a lower copy bought or held, and enhanced', () => {
    beforeEach(() => {
        state.finish = bench(STRONG);
    });

    test('buying +0 and enhancing beats the craft and the listing, and says so', () => {
        const { cost, detail } = both(target(7));
        expect(cost).toBeCloseTo((215.2 + 20.5) * M, 0);
        expect(detail).toMatchObject({ source: 'sim', enhanceSource: expect.anything() });
        expect(sharedRouteText(detail)).toBe(
            'Buy at +0 and enhance to +7: 235.7M, the cheapest usable route compared, ' +
                "100.3M below the advisor's own quote. " +
                'That is the +0 for 215.2M, about 20.5M of enhancing. The shopping list leaves out the enhancing.'
        );
        // It buys that one copy, and nothing of the craft
        expect(detail.sharedRoute.shop).toMatchObject({
            kind: 'enhance',
            owned: false,
            bill: [{ itemHrid: GEMINI, enhancementLevel: 0, count: 1 }],
        });
    });

    test('a listed level between wins when it is the cheapest start', () => {
        ask(GEMINI, 5, 216);
        const { cost, detail } = both(target(7));
        expect(cost).toBeCloseTo((216 + 17) * M, 0);
        expect(detail.sharedRoute.shop.bill).toEqual([{ itemHrid: GEMINI, enhancementLevel: 5, count: 1 }]);
    });

    test('the listing wins when it is the cheapest', () => {
        ask(GEMINI, 7, 230);
        const { cost, detail } = both(target(7));
        expect(cost).toBe(230 * M);
        expect(detail.sharedRoute).toMatchObject({ applied: false, agrees: true, route: 'buy' });
    });

    test.each([
        ['nothing', () => delete state.books[`${GEMINI}:0`]],
        ['only a bid', () => (state.books[`${GEMINI}:0`] = { bid: 1 * M })],
    ])('with %s at +0, it is not bought there', (_label, setup) => {
        setup();
        const { cost, detail } = both(target(7));
        expect(cost).toBeCloseTo(INPUTS + (5.56 + 20.5) * M, 0);
        expect(detail.sharedRoute.route).toBe('craft');
    });

    test('an ask far over the bid is what is paid, not the estimate the guard puts in its place', () => {
        state.books[`${GEMINI}:0`] = { ask: 215.2 * M, bid: 1 * M };
        expect(both(target(7)).cost).toBeCloseTo((215.2 + 20.5) * M, 0);
    });

    test('a mode that buys at the bid buys the lower copy at it', () => {
        state.buySide = 'bid';
        state.books[`${GEMINI}:0`] = { ask: 215.2 * M, bid: 200 * M };
        const { cost, detail } = both(target(7));
        expect(detail.sharedRoute.lowerCopy).toMatchObject({ level: 0, owned: false });
        expect(cost).toBeCloseTo((200 + 20.5) * M, 0);
        // An order at the bid is how that mode buys, so a book with no ask is one it can still join
        state.books[`${GEMINI}:0`] = { bid: 200 * M };
        expect(both(target(7)).cost).toBeCloseTo((200 + 20.5) * M, 0);
    });

    test('a bench that cannot be quoted leaves it out, never as a free enhance', () => {
        state.finish = () => null;
        const { detail } = both(target(7));
        expect(detail.acquisitionComparison.routes.some((route) => route.id === 'enhance')).toBe(false);
    });

    test('a held +0 is enhanced instead, at what it would sell for, and buys nothing', () => {
        state.inventory = [bag(GEMINI, 0, 2)];
        const { cost, detail } = both(target(7));
        expect(cost).toBeLessThan((215.2 + 20.5) * M);
        expect(cost).toBeGreaterThan(20.5 * M);
        expect(detail.sharedRoute).toMatchObject({ route: 'enhance', lowerCopy: { owned: true, level: 0 } });
        expect(detail.sharedRoute.shop).toMatchObject({ kind: 'enhance', owned: true, fromLevel: 0, bill: [] });
        expect(sharedRouteText(detail)).toContain('Enhance your +0 to +7: ');
        expect(sharedRouteText(detail)).toMatch(
            /That is about 20\.5M of enhancing, [\d.]+M for not selling your \+0\.$/
        );
    });

    test.each([
        ['favorite', () => state.favorites.add(`${GEMINI}:0`)],
        ['locked', () => state.locked.add(`${GEMINI}:0`)],
        ['reserved', () => (state.reserved[`${GEMINI}:0`] = 1)],
    ])('a %s +0 is not spent, and buying another beside it is refused by name', (_label, setup) => {
        state.inventory = [bag(GEMINI, 0)];
        setup();
        const { detail } = both(target(7));
        expect(detail.sharedRoute.route).toBe('craft');
        expect(sharedRouteText(detail)).toContain(
            'Buy at +0 and enhance to +7: 235.7M, cheaper but not used. A held copy at that level makes its shopping ambiguous.'
        );
    });

    test('a worn +0 is not spent, and does not stop another being bought', () => {
        state.inventory = [bag(GEMINI, 0, 1, 'hands')];
        expect(both(target(7)).detail.sharedRoute).toMatchObject({
            route: 'enhance',
            lowerCopy: { owned: false, level: 0 },
        });
    });

    test('a held copy the Enhance button would not open is named, not silently used', () => {
        // The button takes the best spare: here the +3, while the +0 is the cheaper one to spend
        state.inventory = [bag(GEMINI, 0), bag(GEMINI, 3)];
        ask(GEMINI, 3, 280);
        const { detail } = both(target(7));
        expect(detail.sharedRoute.shop?.fromLevel).not.toBe(0);
        expect(sharedRouteText(detail)).toContain('The Enhance button would not open that copy of yours.');
    });

    /** The live row: a worn +7 to replace, a +5 to buy */
    const replaceWorn = () => {
        state.inventory = [bag(GEMINI, 7, 1, 'hands')];
        state.finish = (hrid, from, to) => (hrid === GEMINI && from === 5 && to === 10 ? 153.7 * M : null);
        state.books = {};
        ask(GEMINI, 5, 56);
        ask(GEMINI, 7, 85);
        ask(GEMINI, 10, 400);
        return both(target(10, { currentHrid: GEMINI, currentLevel: 7, removedItems: undefined }));
    };

    test('the pieces of the figure add up, the sale of the replaced pair included', () => {
        const { cost, detail } = replaceWorn();
        const { base, inputs, finish, forgone, credit } = detail.sharedRoute.pieces;
        expect(base + inputs + finish + forgone - credit).toBeCloseTo(cost, 0);
        const text = sharedRouteText(detail);
        expect(text).toContain('Buy at +5 and enhance to +10: 128.1M');
        expect(text).toContain(
            'That is the +5 for 56.0M, about 153.7M of enhancing, less 81.6M from selling your +7. ' +
                'The shopping list leaves out the enhancing.'
        );
        expect(text).not.toContain('of it');
    });

    test('a passed-over route is quoted after the same sale as the chosen one', () => {
        // The bag +5 is a favorite, so no second one can be bought beside it; the +6 can
        state.favorites.add(`${GEMINI}:5`);
        state.inventory = [bag(GEMINI, 7, 1, 'hands'), bag(GEMINI, 5)];
        state.finish = (_hrid, from, to) => (to === 10 ? ({ 5: 153.7 * M, 6: 150 * M }[from] ?? null) : null);
        state.books = {};
        ask(GEMINI, 5, 56);
        ask(GEMINI, 6, 70);
        ask(GEMINI, 7, 85);
        ask(GEMINI, 10, 400);
        const { cost, detail } = both(target(10, { currentHrid: GEMINI, currentLevel: 7, removedItems: undefined }));
        const [over] = detail.sharedRoute.passed;
        expect(over.pieces.credit).toBe(detail.sharedRoute.pieces.credit);
        expect(cost - over.real).toBeCloseTo(70 * M + 150 * M - (56 + 153.7) * M, 0);
        expect(sharedRouteText(detail)).toContain(
            'Buy at +5 and enhance to +10: 128.1M after selling your +7, cheaper but not used. '
        );
    });

    test.each([
        [250, 'Craft from Chrono Gloves +10, always +7: 240.0M, cheaper but not used'],
        [230, 'Craft from Chrono Gloves +10, always +7: 240.0M not used'],
        [null, 'Craft from Chrono Gloves +10, always +7: 240.0M not used'],
    ])('a kept quote of %sM calls the route cheaper only when it is', (own, route) => {
        const sharedRoute = {
            applied: false,
            route: 'craft',
            real: 240 * M,
            advisorNet: own === null ? null : own * M,
            craftBase: { name: 'Chrono Gloves', level: 10, owned: false, odds: 'always +7' },
            reason: 'Why.',
        };
        expect(sharedRouteText({ sharedRoute }, { showKept: true })).toBe(`Advisor's own quote (${route}): Why.`);
    });

    test('a stamp saved without its pieces names the route and quotes no part', () => {
        const { detail } = replaceWorn();
        delete detail.sharedRoute.pieces;
        expect(sharedRouteText(detail)).toMatch(/the advisor's own quote\.$/);
    });

    test('Iron Cow buys no lower copy, and may enhance a held one', () => {
        state.ironCow = true;
        const none = both(target(7)).detail.acquisitionComparison.routes;
        expect(none.some((route) => route.id === 'enhance')).toBe(false);
        state.inventory = [bag(GEMINI, 0)];
        expect(both(target(7)).detail.sharedRoute.lowerCopy).toMatchObject({ owned: true });
    });

    test('+0 has no lower copy to start from', () => {
        const { detail } = both(target(0));
        expect(detail.acquisitionComparison.routes.some((route) => route.id === 'enhance')).toBe(false);
    });

    test('Prefer Craft still crafts, and does not call it the cheapest', () => {
        state.preference = 'craft';
        const { detail } = both(target(7));
        expect(detail.sharedRoute.route).toBe('craft');
        expect(sharedRouteText(detail)).toContain('Priced by Craft, your preferred route: 244.7M');
    });

    test('an enhancement row on the worn pair keeps its own quote, which is that enhance', () => {
        state.inventory = [bag(GEMINI, 5, 1, 'hands')];
        const { cost, detail } = both({
            type: 'enhancement',
            slot: '/equipment_types/hands',
            currentHrid: GEMINI,
            currentLevel: 5,
            upgradeHrid: GEMINI,
            upgradeLevel: 7,
        });
        expect(cost).toBeCloseTo(17 * M, 0);
        expect(detail.sharedRoute.applied).toBe(false);
        expect(detail.sharedRoute.passed).toBeUndefined();
    });
});
