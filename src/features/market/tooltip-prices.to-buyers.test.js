/** @vitest-environment happy-dom */

/**
 * The alchemy rows' second figure, what selling straight to buyers gives, through the real calculators, price reader
 * and retransmute planner: only the game, the settings and the order books are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
    settings: {},
    books: {},
    custom: {},
    realCapes: false,
    gameMode: 'standard',
    game: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key] ?? false,
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        isFeatureEnabled: () => false,
        onSettingChange: () => () => {},
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_TOOLTIP_LOSS: '#f00',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.game,
        getItemDetails: (hrid) => state.game.itemDetailMap[hrid] ?? null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 100 }],
        getEquipment: () => new Map(),
        getInventory: () => [],
        getActionDrinkSlots: () => [],
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getCurrentCharacterGameMode: () => state.gameMode,
        getMarketItemValues: () => null,
        characterData: {},
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => true,
        getPrice: (hrid, level = 0) => state.books[level > 0 ? `${hrid}+${level}` : hrid] ?? null,
        on: () => () => {},
        off: () => {},
    },
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: (hrid, _level, side = 'sell') => state.custom[hrid]?.[side] ?? null,
    getCustomPriceVersion: () => Object.keys(state.custom).length,
    getCustomPriceOverrides: () => state.custom,
}));
vi.mock('../enhancement/untradable-cape-value.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        getUntradableCapeValue: (...args) =>
            state.realCapes ? real.getUntradableCapeValue(...args) : { value: 100_000, partial: false },
    };
});

const { default: tooltipPrices } = await import('./tooltip-prices.js');
const { default: calculator } = await import('./alchemy-profit-calculator.js');
const { default: containers } = await import('./expected-value-calculator.js');
const { clearRetransmuteCaches } = await import('../../utils/retransmute-value.js');
const { applyMarketValuesMessage, adoptStoredRangeState, _resetMarketValues } =
    await import('../../utils/market-values.js');
const { formatKMB } = await import('../../utils/formatters.js');

const SWORD = '/items/cheese_sword';
const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const BOOK = '/items/frenzy';
const PUNCTURE = '/items/puncture';
const VAMPIRISM = '/items/vampirism';
const ESSENCE = '/items/alchemy_essence';
const CRATE = '/items/small_artisans_crate';
const PEARL = '/items/pearl';
const PRIME = '/items/prime_catalyst';

const drop = (itemHrid, dropRate, count = 1) => ({ itemHrid, dropRate, minCount: count, maxCount: count });
const action = (type) => ({
    hrid: `/actions/alchemy/${type}`,
    type: '/action_types/alchemy',
    baseTimeCost: 20_000_000_000,
    levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
});

/** The rows of one hovered item, as the player reads them */
const rowsOf = async (hrid, level = 0) => {
    const el = document.createElement('div');
    el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
    await tooltipPrices.injectMultiActionProfitDisplay(el, hrid, level);
    const lines = [...el.querySelectorAll('.market-multi-action-injected div')].filter((div) =>
        div.textContent.startsWith('•')
    );
    return Object.fromEntries(
        lines.map((div) => [
            div.textContent.match(/^• (\w+)/)[1].toLowerCase(),
            { text: div.textContent.trim(), buyers: div.querySelector('.mwi-to-buyers') },
        ])
    );
};
/** What the calculator itself says in another pricing mode, on the setup the listed row uses */
const inMode = (mode, compute) => {
    const before = state.settings.profitCalc_pricingMode;
    state.settings.profitCalc_pricingMode = mode;
    containers.containerCache.clear();
    try {
        return compute();
    } finally {
        state.settings.profitCalc_pricingMode = before;
        containers.containerCache.clear();
    }
};
const transmuteOf = (hrid) => calculator.calculateAllProfits(hrid).transmute;

beforeEach(() => {
    window.Toolasha = { Market: { alchemyProfitCalculator: calculator, expectedValueCalculator: containers } };
    state.gameMode = 'standard';
    state.custom = {};
    state.realCapes = false;
    state.settings = { itemTooltip_multiActionProfit: true, profitCalc_pricingMode: 'hybrid' };
    state.books = {
        [SWORD]: { ask: 1000, bid: 900 },
        [CHEESE]: { ask: 500, bid: 300 },
        [MILK]: { ask: 400, bid: 350 },
        [BOOK]: { ask: 1000, bid: 800 },
        [PUNCTURE]: { ask: 90_000, bid: 40_000 },
        [VAMPIRISM]: { ask: 70_000, bid: 50_000 },
        [ESSENCE]: { ask: 300, bid: 250 },
        [PEARL]: { ask: 20_000, bid: 5_000 },
    };
    state.game = {
        actionDetailMap: Object.fromEntries(
            ['coinify', 'decompose', 'transmute'].map((type) => [`/actions/alchemy/${type}`, action(type)])
        ),
        openableLootDropMap: { [CRATE]: [{ itemHrid: PEARL, dropRate: 1, minCount: 2, maxCount: 4 }] },
        itemDetailMap: {
            [SWORD]: {
                name: 'Cheese Sword',
                isTradable: true,
                sellPrice: 1000,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    isCoinifiable: true,
                    decomposeItems: [
                        { itemHrid: CHEESE, count: 6 },
                        { itemHrid: MILK, count: 3 },
                    ],
                },
            },
            [CHEESE]: { name: 'Cheese', isTradable: true },
            [MILK]: { name: 'Milk', isTradable: true },
            [BOOK]: {
                name: 'Frenzy',
                isTradable: true,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [drop(BOOK, 0.4), drop(PUNCTURE, 0.3), drop(VAMPIRISM, 0.3)],
                },
            },
            [PUNCTURE]: { name: 'Puncture', isTradable: true },
            [VAMPIRISM]: { name: 'Vampirism', isTradable: true },
            [ESSENCE]: { name: 'Alchemy Essence', isTradable: true },
            [CRATE]: { name: "Small Artisan's Crate", isOpenable: true },
            [PEARL]: { name: 'Pearl', isTradable: true },
        },
    };
    containers.containerCache.clear();
    containers.containerMissingCounts.clear();
    containers.containerEstimatedCounts.clear();
    clearRetransmuteCaches();
    _resetMarketValues();
});
afterEach(() => {
    delete window.Toolasha;
    vi.restoreAllMocks();
});

describe('selling straight to buyers, beside the listed alchemy profit', () => {
    test('Transmute and Decompose show the figure the instant-sale mode gives; Coinify pays coins and shows none', async () => {
        const sold = inMode('conservative', () => calculator.calculateAllProfits(BOOK).transmute.profitPerHour);
        const broken = inMode('conservative', () => calculator.calculateAllProfits(SWORD).decompose.profitPerHour);

        const { transmute } = await rowsOf(BOOK);
        expect(transmute.buyers.textContent).toBe(`${formatKMB(sold)} to buyers`);
        expect(transmute.text).toMatch(/^• Transmute: [\d.]+[KM]\/hr \([\d.]+K\/action\), [\d.]+[KM] to buyers$/);

        const { decompose, coinify } = await rowsOf(SWORD);
        expect(decompose.buyers.textContent).toBe(`${formatKMB(broken)} to buyers`);
        expect(coinify.buyers).toBeNull();
    });

    test('a player who buys with a waiting order still does: only the sell side moves', async () => {
        state.settings.profitCalc_pricingMode = 'optimistic';
        state.settings.profitCalc_patientTickBuy = true;
        const sold = inMode('patientBuy', () => transmuteOf(BOOK));
        const listed = transmuteOf(BOOK);
        const result = calculator.resultAtBuyersPrices(listed);
        expect(result.profitPerHour).toBeCloseTo(sold.profitPerHour, 6);
        expect(result.requirementCosts[0].price).toBe(listed.requirementCosts[0].price);
        expect(result.requirementCosts[0].price).toBeGreaterThan(800);
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).toBe(`${formatKMB(sold.profitPerHour)} to buyers`);
    });

    test('keeps the catalyst the row shows, though a cheaper one would win at these bids', async () => {
        state.game.itemDetailMap[PRIME] = { name: 'Prime Catalyst', isTradable: true };
        state.books[PRIME] = { ask: 5000, bid: 4900 };
        state.books[PUNCTURE].bid = 200;
        state.books[VAMPIRISM].bid = 200;
        const listed = transmuteOf(BOOK);
        expect(listed.winningCatalystHrid).toBe(PRIME);
        expect(inMode('conservative', () => transmuteOf(BOOK)).winningCatalystHrid).toBeNull();
        const result = calculator.resultAtBuyersPrices(listed);
        expect(result.winningCatalystHrid).toBe(PRIME);
        const { buyers } = (await rowsOf(BOOK)).transmute;
        expect(buyers.textContent).toBe(`${formatKMB(result.profitPerHour)} to buyers`);
        expect(buyers.getAttribute('style')).toContain('#f00');
    });

    test('nothing when both figures read the same, when the mode already sells to buyers, or for an Iron Cow', async () => {
        const run = vi.spyOn(calculator, 'resultAtBuyersPrices');
        expect((await rowsOf(BOOK)).transmute.buyers).not.toBeNull();
        expect(run).toHaveBeenCalledTimes(1);

        for (const book of Object.values(state.books)) book.bid = book.ask;
        expect((await rowsOf(BOOK)).transmute.buyers).toBeNull();

        run.mockClear();
        state.books[PUNCTURE].bid = 40_000;
        for (const mode of ['conservative', 'patientBuy']) {
            state.settings.profitCalc_pricingMode = mode;
            expect((await rowsOf(BOOK)).transmute.buyers).toBeNull();
        }
        state.settings.profitCalc_pricingMode = 'hybrid';
        for (const gameMode of ['ironcow', 'legacy_ironcow']) {
            state.gameMode = gameMode;
            expect((await rowsOf(BOOK)).transmute.buyers).toBeNull();
        }
        // An item with no alchemy row, and one with only Coinify, cost no extra run either
        state.gameMode = 'standard';
        delete state.game.itemDetailMap[SWORD].alchemyDetail.decomposeItems;
        await rowsOf(SWORD);
        await rowsOf(CHEESE);
        expect(run.mock.calls.filter(([profit]) => profit.actionType !== 'coinify')).toHaveLength(0);
    });

    test('follows a price refresh and a pricing mode change on the next hover', async () => {
        const first = (await rowsOf(BOOK)).transmute.buyers.textContent;
        state.books[PUNCTURE] = { ask: 90_000, bid: 80_000 };
        const second = (await rowsOf(BOOK)).transmute.buyers.textContent;
        expect(second).not.toBe(first);
        state.settings.profitCalc_pricingMode = 'optimistic';
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).not.toBe(second);
        state.settings.profitCalc_pricingMode = 'conservative';
        expect((await rowsOf(BOOK)).transmute.buyers).toBeNull();
    });

    test('the personal-use switch leaves the tax out of both figures', async () => {
        state.settings.profitCalc_excludeSellTax = true;
        const untaxed = inMode(
            'conservative',
            () => calculator.calculateAllProfits(BOOK, 0, { honorExcludeSellTax: true }).transmute.profitPerHour
        );
        const { buyers, text } = (await rowsOf(BOOK)).transmute;
        expect(buyers.textContent).toBe(`${formatKMB(untaxed)} ⚠ to buyers`);
        expect(buyers.title).toContain('Sell tax excluded');
        expect(text.match(/⚠/g)).toHaveLength(2);
    });

    test('leaves the shared container values in the player’s own pricing', async () => {
        const run = calculator.resultAtBuyersPrices(transmuteOf(BOOK));
        const own = containers.containerCache.get(CRATE);
        expect(own).toBe(3 * 19_200);
        containers.containerCache.clear();
        const cold = calculator.resultAtBuyersPrices({ ...run, actionType: 'transmute' });
        expect(containers.containerCache.has(CRATE)).toBe(false);
        expect(cold.dropRevenues.find((row) => row.isRare).price).toBe(3 * 4_800);
    });
});

describe('outputs nobody is buying', () => {
    /** Official values, so the price reader fills an empty side with an estimate as it does in game */
    const values = () =>
        applyMarketValuesMessage({
            marketValuesVersion: 1,
            marketItemValues: { [PUNCTURE]: { 0: 85_000 }, [VAMPIRISM]: { 0: 65_000 }, [ESSENCE]: { 0: 280 } },
        });

    test.each([
        ['with a usual price to fall back on', true],
        ['with no price at all on that side', false],
    ])('%s, the row says so and prints no sum', async (_label, estimated) => {
        if (estimated) values();
        state.books[PUNCTURE].bid = null;
        const some = (await rowsOf(BOOK)).transmute;
        expect(some.buyers.textContent).toBe('not all have buyers');
        expect(some.buyers.title).toContain('for: Puncture.');
        expect(some.text).not.toContain('to buyers');

        state.books[VAMPIRISM].bid = null;
        const none = (await rowsOf(BOOK)).transmute;
        expect(none.buyers.textContent).toBe('no buyers');
        expect(none.buyers.title).toContain('for: Puncture, Vampirism.');
    });

    test('a returned copy is used again, so it needs no buyer', async () => {
        state.books[BOOK].bid = null;
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).toMatch(/ to buyers$/);
    });

    test('the essence every action drops needs one', async () => {
        values();
        state.books[ESSENCE].bid = null;
        const { buyers } = (await rowsOf(BOOK)).transmute;
        expect(buyers.textContent).toBe('not all have buyers');
        expect(buyers.title).toContain('for: Alchemy Essence.');
    });

    test('Decompose with nothing anybody buys', async () => {
        state.books[CHEESE].bid = null;
        expect((await rowsOf(SWORD)).decompose.buyers.textContent).toBe('not all have buyers');
        state.books[MILK].bid = null;
        expect((await rowsOf(SWORD)).decompose.buyers.textContent).toBe('no buyers');
    });

    test('an enhanced item needs a buyer for its Enhancing Essence too', async () => {
        const essence = '/items/enhancing_essence';
        state.game.itemDetailMap[essence] = { name: 'Enhancing Essence', isTradable: true };
        state.books[`${SWORD}+5`] = { ask: 9000, bid: 8000 };
        state.books[essence] = { ask: 1000, bid: 600 };
        expect((await rowsOf(SWORD, 5)).decompose.buyers.textContent).toMatch(/^[-\d.]+[KM] to buyers$/);
        state.books[essence].bid = null;
        const { buyers } = (await rowsOf(SWORD, 5)).decompose;
        expect(buyers.textContent).toBe('not all have buyers');
        expect(buyers.title).toContain('for: Enhancing Essence.');
        // With neither of the others wanted either, nobody buys anything it makes
        state.books[CHEESE].bid = null;
        state.books[MILK].bid = null;
        expect((await rowsOf(SWORD, 5)).decompose.buyers.textContent).toBe('no buyers');
    });

    test('a Labyrinth Token has a buyer when the thing it is worth has one', async () => {
        const [token, shard] = ['/items/labyrinth_token', '/items/labyrinth_refinement_shard'];
        state.game.itemDetailMap[token] = { name: 'Labyrinth Token' };
        state.game.itemDetailMap[shard] = { name: 'Labyrinth Refinement Shard', isTradable: true };
        state.game.labyrinthShopItemDetailMap = { a: { itemHrid: shard, cost: { count: 500 }, outputCount: 1 } };
        state.game.itemDetailMap[SWORD].alchemyDetail.decomposeItems = [{ itemHrid: token, count: 5 }];
        state.books[shard] = { ask: 3_000_000, bid: 2_000_000 };
        applyMarketValuesMessage({ marketValuesVersion: 1, marketItemValues: { [shard]: { 0: 2_900_000 } } });
        expect((await rowsOf(SWORD)).decompose.buyers.textContent).toMatch(/^[\d.]+[KM] to buyers$/);
        state.books[shard].bid = null;
        const { buyers } = (await rowsOf(SWORD)).decompose;
        expect(buyers.textContent).toBe('no buyers');
        expect(buyers.title).toContain('for: Labyrinth Token.');
    });

    test('an untradable cape has none', async () => {
        const cape = '/items/chance_cape';
        state.game.itemDetailMap[cape] = { name: 'Chance Cape', equipmentDetail: { type: '/equipment_types/back' } };
        state.game.itemDetailMap[BOOK].alchemyDetail.transmuteDropTable = [drop(cape, 0.5), drop(PUNCTURE, 0.5)];
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).toBe('not all have buyers');
    });

    test('a buy offer held back for being far from the usual price marks the figure', async () => {
        values();
        adoptStoredRangeState(true, Date.now());
        state.settings.market_priceChecks = true;
        state.books[PUNCTURE] = { ask: 90_000, bid: 47_000, bidEstimated: true };
        const { buyers } = (await rowsOf(BOOK)).transmute;
        expect(buyers.textContent).toMatch(/^~[\d.]+[KM] to buyers$/);
        expect(buyers.title).toContain('a usual price is counted: Puncture');
    });

    test('a bonus crate with something unpriced inside marks the figure as a floor', async () => {
        delete state.books[PEARL];
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).toMatch(/^≥[\d.]+[KM] to buyers$/);
    });

    test('the estimated price note stays about the listed price', async () => {
        values();
        state.books[PUNCTURE] = { ask: null, bid: 40_000 };
        const el = document.createElement('div');
        el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
        await tooltipPrices.injectMultiActionProfitDisplay(el, BOOK, 0);
        expect(el.textContent).toContain('Estimated price: Puncture ~85.0K');
        expect(el.querySelector('.mwi-to-buyers').textContent).toMatch(/^[\d.]+[KM] to buyers$/);
    });
});

describe('the Retransmute row', () => {
    beforeEach(() => {
        state.settings.alchemy_retransmute = true;
        state.settings.actionPanel_craftingPlanGoldPerHour = 1_000;
        // Vampirism is cheap and transmutes into Puncture, so putting it back in beats selling it
        state.books[VAMPIRISM] = { ask: 2_000, bid: 1_500 };
        state.game.itemDetailMap[VAMPIRISM].alchemyDetail = {
            bulkMultiplier: 1,
            transmuteSuccessRate: 0.9,
            transmuteDropTable: [drop(PUNCTURE, 1)],
        };
    });

    test('shows its own figure at buyers’ prices, the one the instant-sale mode gives', async () => {
        const inBuyersMode = await (async () => {
            state.settings.profitCalc_pricingMode = 'conservative';
            const rows = await rowsOf(BOOK);
            state.settings.profitCalc_pricingMode = 'hybrid';
            containers.containerCache.clear();
            return rows.retransmute.text.match(/: (\S+)\/hr/)[1];
        })();
        const first = await rowsOf(BOOK);
        expect(first.retransmute.buyers.textContent).toBe(`${inBuyersMode} to buyers`);
        expect(first.retransmute.buyers.textContent).not.toBe(first.transmute.buyers.textContent);
        // Neither side's plan is served for the other on a second hover
        expect(await rowsOf(BOOK).then((rows) => rows.retransmute.text)).toBe(first.retransmute.text);
    });

    test('is a real sale under the personal-use switch too, as the row itself is', async () => {
        const taxed = (await rowsOf(BOOK)).retransmute.buyers.textContent;
        state.settings.profitCalc_excludeSellTax = true;
        const rows = await rowsOf(BOOK);
        expect(rows.retransmute.buyers.textContent).toBe(taxed);
        expect(rows.transmute.buyers.textContent).toContain('⚠');
    });

    test('a book met only further down with no buyer makes the figure a floor', async () => {
        const deep = '/items/smack';
        state.game.itemDetailMap[deep] = { name: 'Smack', isTradable: true };
        state.books[deep] = { ask: 5_000, bid: null };
        state.game.itemDetailMap[VAMPIRISM].alchemyDetail.transmuteDropTable = [drop(PUNCTURE, 0.9), drop(deep, 0.1)];
        const rows = await rowsOf(BOOK);
        expect(rows.transmute.buyers.textContent).toMatch(/^[\d.]+[KM] to buyers$/);
        expect(rows.retransmute.buyers.textContent).toMatch(/^≥[\d.]+[KM] to buyers$/);
    });

    test('says so when an output has no buyer', async () => {
        state.books[PUNCTURE].bid = null;
        const rows = await rowsOf(BOOK);
        expect(rows.retransmute.buyers.textContent).toBe('not all have buyers');
    });
});

describe('a price the player set is not a buyer', () => {
    test('a custom sell price above the bid is left out of the buyers figure, the row keeps it', async () => {
        const unset = inMode('conservative', () => transmuteOf(BOOK).profitPerHour);
        state.custom[PUNCTURE] = { sell: 500_000 };
        state.custom[ESSENCE] = { sell: 90_000 };
        state.custom[PEARL] = { sell: 900_000 };
        const listed = transmuteOf(BOOK);
        const result = calculator.resultAtBuyersPrices(listed);
        expect(result.profitPerHour).toBeCloseTo(unset, 6);
        expect(result.dropRevenues.find((row) => row.itemHrid === PUNCTURE).price).toBe(40_000);
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).toBe(`${formatKMB(unset)} to buyers`);
        // The row's own figures are what they were before the second run, custom prices included
        containers.containerCache.clear();
        expect(transmuteOf(BOOK).profitPerHour).toBeCloseTo(listed.profitPerHour, 6);
        expect(listed.dropRevenues.find((row) => row.itemHrid === PUNCTURE).price).toBe(500_000);
        expect(listed.profitPerHour).toBeGreaterThan(unset);
    });

    test('a custom sell price with no buy offer prints no sum', async () => {
        state.custom[PUNCTURE] = { sell: 500_000 };
        state.books[PUNCTURE].bid = null;
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).toBe('not all have buyers');
        state.books[VAMPIRISM].bid = null;
        state.custom[VAMPIRISM] = { sell: 500_000 };
        expect((await rowsOf(BOOK)).transmute.buyers.textContent).toBe('no buyers');
    });

    test('a custom buy price on the input is kept', () => {
        state.custom[BOOK] = { buy: 123, sell: 999_999 };
        const listed = transmuteOf(BOOK);
        const result = calculator.resultAtBuyersPrices(listed);
        expect(listed.requirementCosts[0].price).toBe(123);
        expect(result.requirementCosts[0].price).toBe(123);
    });

    test('a retransmuted book is sold at its bid', async () => {
        state.settings.alchemy_retransmute = true;
        state.settings.actionPanel_craftingPlanGoldPerHour = 1_000;
        state.books[VAMPIRISM] = { ask: 2_000, bid: 1_500 };
        state.game.itemDetailMap[VAMPIRISM].alchemyDetail = {
            bulkMultiplier: 1,
            transmuteSuccessRate: 0.9,
            transmuteDropTable: [drop(PUNCTURE, 1)],
        };
        const unset = (await rowsOf(BOOK)).retransmute.buyers.textContent;
        state.custom[PUNCTURE] = { sell: 500_000 };
        clearRetransmuteCaches();
        expect((await rowsOf(BOOK)).retransmute.buyers.textContent).toBe(unset);
    });

    test('a token’s shop item needs a real buyer, custom price or not', async () => {
        const [token, shard] = ['/items/labyrinth_token', '/items/labyrinth_refinement_shard'];
        state.game.itemDetailMap[token] = { name: 'Labyrinth Token' };
        state.game.itemDetailMap[shard] = { name: 'Labyrinth Refinement Shard', isTradable: true };
        state.game.labyrinthShopItemDetailMap = { a: { itemHrid: shard, cost: { count: 500 }, outputCount: 1 } };
        state.game.itemDetailMap[SWORD].alchemyDetail.decomposeItems = [{ itemHrid: token, count: 5 }];
        state.books[shard] = { ask: 3_000_000, bid: null };
        state.custom[shard] = { sell: 9_000_000 };
        applyMarketValuesMessage({ marketValuesVersion: 1, marketItemValues: { [shard]: { 0: 2_900_000 } } });
        expect((await rowsOf(SWORD)).decompose.buyers.textContent).toBe('no buyers');
    });

    test('a token inside a bonus crate is priced off the bid for a Hybrid player', () => {
        const [token, shard] = ['/items/labyrinth_token', '/items/labyrinth_refinement_shard'];
        state.settings['expectedValue_respectPricingMode'] = true;
        state.settings.networth_includeLabyrinthTokens = true;
        state.game.itemDetailMap[token] = { name: 'Labyrinth Token' };
        state.game.itemDetailMap[shard] = { name: 'Labyrinth Refinement Shard', isTradable: true };
        state.game.labyrinthShopItemDetailMap = { a: { itemHrid: shard, cost: { count: 10 }, outputCount: 1 } };
        state.game.openableLootDropMap[CRATE] = [{ itemHrid: token, dropRate: 1, minCount: 10, maxCount: 10 }];
        state.books[shard] = { ask: 3_000_000, bid: 2_000_000 };
        const rare = (result) => result.dropRevenues.find((row) => row.isRare).price;
        const sold = inMode('conservative', () => rare(transmuteOf(BOOK)));
        const listed = transmuteOf(BOOK);
        expect(rare(calculator.resultAtBuyersPrices(listed))).toBeCloseTo(sold, 6);
        expect(sold).toBeLessThan(rare(listed));
    });

    test('a shop piece with a custom sell price counts at its decompose route inside a box', () => {
        const [compass, labEssence] = ['/items/explorers_compass', '/items/labyrinth_essence'];
        state.game.itemDetailMap[compass] = {
            name: 'Compass',
            isTradable: true,
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: labEssence, count: 100 }] },
        };
        state.game.itemDetailMap[labEssence] = { name: 'Labyrinth Essence', isTradable: true };
        state.game.labyrinthShopItemDetailMap = { a: { itemHrid: compass, cost: { count: 1 }, outputCount: 1 } };
        state.game.openableLootDropMap[CRATE] = [{ itemHrid: compass, dropRate: 1, minCount: 1, maxCount: 1 }];
        state.books[labEssence] = { ask: 300, bid: 200 };
        const value = () => containers.calculateContainerValueAtTaxRate(CRATE, 0.02);
        const route = inMode('conservative', value);
        state.custom[compass] = { sell: 9_000_000 };
        expect(value()).toBeGreaterThan(8_000_000);
        expect(calculator.atBuyersPrices(value)).toBeCloseTo(route, 6);
    });
});

describe('an untradable cape put in', () => {
    const CAPE = '/items/chance_cape';

    beforeEach(() => {
        state.realCapes = true;
        state.settings.untradableCapeBaseValue = 'decompose';
        state.game.itemDetailMap[CAPE] = {
            name: 'Chance Cape',
            equipmentDetail: { type: '/equipment_types/back' },
            alchemyDetail: {
                bulkMultiplier: 1,
                transmuteSuccessRate: 0.6,
                transmuteDropTable: [drop(CAPE, 0.4), drop(PUNCTURE, 0.6)],
                decomposeItems: [{ itemHrid: ESSENCE, count: 1000 }],
            },
        };
        state.books[ESSENCE] = { ask: 200, bid: 150 };
    });

    test.each(['decompose', 'transmute'])('%s: the buyers run pays the input price the row shows', (actionType) => {
        const listed = calculator.calculateAllProfits(CAPE)[actionType];
        const result = calculator.resultAtBuyersPrices(listed);
        const price = listed.requirementCosts[0].price;
        // 1,000 essence at the 200 ask after tax, not at the 150 bid
        expect(price).toBe(192_000);
        expect(result.requirementCosts[0].price).toBe(price);
        // The input, less the copies a transmute hands back, is what an attempt and a failure cost
        const material = actionType === 'decompose' ? price : price * (1 - 0.4 * result.successRate);
        expect(result.requirementCosts[0].costPerAction).toBeCloseTo(material, 6);
        const coins = result.requirementCosts.find((cost) => cost.itemHrid === '/items/coin')?.costPerAction ?? 0;
        expect(result.costPerAttempt).toBeCloseTo(material + coins + (result.catalystCost?.costPerAttempt ?? 0), 6);
        expect(calculator.calculateAllProfits(CAPE)[actionType].requirementCosts[0].price).toBe(price);
    });
});
