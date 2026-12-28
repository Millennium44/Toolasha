/** @vitest-environment happy-dom */

/**
 * The tooltip's hourly alchemy and craft figures held to what the market trades, as the Alchemy Lookup holds them:
 * the real calculators and volume bound, with only the game, the settings, the books and the history as stand-ins.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
    settings: {},
    books: {},
    custom: {},
    realCapes: false,
    marketData: null,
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
        get marketData() {
            return state.marketData;
        },
        get lastFetchTimestamp() {
            return Date.now();
        },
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
const { computeGetIt, computeUseIt } = await import('./alchemy-lookup.js');
const { itemCandidates, lookupMarketPricing, sourceSupply, clearInsteadCache } =
    await import('./alchemy-instead-of-buying.js');
const { boundResultHour } = await import('./alchemy-hour-bound.js');
const { default: marketLiquidity } = await import('../planner/market-liquidity.js');
const { clearRetransmuteCaches } = await import('../../utils/retransmute-value.js');
const { formatKMB } = await import('../../utils/formatters.js');

const SWORD = '/items/cheese_sword';
const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const EYE = '/items/eye';
const GEM = '/items/gem';
const ESSENCE = '/items/alchemy_essence';
const CRATE = '/items/small_artisans_crate';

/** Traded units a day by item; absent is not measured */
let volumes;
/** What a lookup would answer, before it has been made */
let pool;

const action = (type) => ({
    hrid: `/actions/alchemy/${type}`,
    type: '/action_types/alchemy',
    baseTimeCost: 20_000_000_000,
    levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
});

const volumeOf = (hrid, level = 0) => {
    const key = level > 0 ? `${hrid}+${level}` : hrid;
    return volumes[key] === undefined ? null : { itemHrid: hrid, unitsPerDay: volumes[key], days: 30, known: true };
};

beforeEach(() => {
    volumes = {};
    pool = {};
    window.Toolasha = {
        Market: { alchemyProfitCalculator: calculator, expectedValueCalculator: containers },
        Actions: {
            marketLiquidity: {
                ...marketLiquidity,
                cachedDailyVolume: volumeOf,
                dailyVolume: vi.fn(async (hrid, level = 0) => {
                    const key = level > 0 ? `${hrid}+${level}` : hrid;
                    if (pool[key] !== undefined) volumes[key] = pool[key];
                    return volumeOf(hrid, level) ?? { itemHrid: hrid, unitsPerDay: 0, days: 0, known: false };
                }),
            },
        },
    };
    state.gameMode = 'standard';
    state.marketData = null;
    state.settings = {
        itemTooltip_multiActionProfit: true,
        itemTooltip_instead: true,
        profitCalc_pricingMode: 'hybrid',
        profitCalc_liquidityCap: true,
    };
    state.books = {
        [SWORD]: { ask: 1000, bid: 900 },
        [CHEESE]: { ask: 500, bid: 300 },
        [MILK]: { ask: 400, bid: 350 },
        [EYE]: { ask: 1000, bid: 900 },
        [GEM]: { ask: 90_000, bid: 80_000 },
        [ESSENCE]: { ask: 300, bid: 250 },
    };
    state.game = {
        actionDetailMap: Object.fromEntries(
            ['coinify', 'decompose', 'transmute'].map((type) => [`/actions/alchemy/${type}`, action(type)])
        ),
        openableLootDropMap: {},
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
            [EYE]: {
                name: 'Eye',
                isTradable: true,
                sellPrice: 10,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    isCoinifiable: true,
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [{ itemHrid: GEM, dropRate: 1, minCount: 1, maxCount: 1 }],
                },
            },
            [GEM]: { name: 'Gem', isTradable: true },
            [ESSENCE]: { name: 'Alchemy Essence', isTradable: true },
            [CRATE]: { name: "Small Artisan's Crate" },
        },
    };
    containers.containerCache.clear();
    clearRetransmuteCaches();
    clearInsteadCache();
});
afterEach(() => {
    delete window.Toolasha;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

/** A hovered tooltip on the page */
const tooltip = () => {
    const el = document.createElement('div');
    el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
    el.dataset.pricesProcessedItem = 'hovered';
    document.body.appendChild(el);
    return el;
};
const rowsIn = (el) =>
    [...el.querySelectorAll('.market-multi-action-injected div')]
        // The rows only: the list around them starts with the first one's bullet too
        .filter((div) => div.textContent.startsWith('•') && !div.querySelector('div'))
        .map((div) => div.textContent.trim());
const rowsOf = async (hrid) => {
    const el = tooltip();
    await tooltipPrices.injectMultiActionProfitDisplay(el, hrid, 0);
    return rowsIn(el);
};
const transmute = () => calculator.calculateAllProfits(EYE).transmute;
const lookupTransmute = (heldOf = () => 0) => {
    const { askOf, sellOf } = lookupMarketPricing();
    return computeUseIt(EYE, {
        askOf,
        sellOf,
        modeOf: () => 'sell',
        getItemDetails: (hrid) => state.game.itemDetailMap[hrid],
        candidatesOf: itemCandidates,
        actions: ['transmute'],
        supplyOf: sourceSupply,
        heldOf,
    }).actions[0];
};

describe('the listed alchemy profit and what the market trades', () => {
    test('a busy item reads as it did, capped or not', async () => {
        for (const hrid of [EYE, GEM, ESSENCE]) volumes[hrid] = 10_000_000;
        const on = await rowsOf(EYE);
        state.settings.profitCalc_liquidityCap = false;
        expect(await rowsOf(EYE)).toEqual(on);
        expect(on.join(' ')).not.toContain('capped');
    });

    test('a slow input cuts the hour, names why and drops the row below what can be had', async () => {
        volumes = { [EYE]: 960, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        const raw = transmute().profitPerHour;
        const bound = boundResultHour(transmute());
        expect(bound.supply.label).toBe('buy-capped');
        expect(bound.perHour).toBeLessThan(raw);

        const rows = await rowsOf(EYE);
        expect(rows.find((row) => row.includes('Transmute'))).toContain(`${formatKMB(bound.perHour)}/hr (buy-capped)`);
        expect(rows).toHaveLength(2);

        state.settings.profitCalc_liquidityCap = false;
        const off = await rowsOf(EYE);
        expect(off[0]).toContain(`Transmute: ≥ ${formatKMB(raw)}/hr`);
        expect(off.join(' ')).not.toContain('capped');
    });

    test('a rarely sold input says so instead of a figure and comes last', async () => {
        volumes = { [EYE]: 1, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        const rows = await rowsOf(EYE);
        expect(rows.at(-1)).toMatch(/^• (Transmute|Coinify): rarely sold/);
        expect(rows.join(' ')).not.toMatch(/NaN|null/);
    });

    test('a slow output is held too, and the Lookup reads the same', async () => {
        volumes = { [EYE]: 10_000_000, [GEM]: 240, [ESSENCE]: 10_000_000 };
        const bound = boundResultHour(transmute());
        expect(bound.supply.label).toBe('vol-capped');
        const figure = lookupTransmute().market;
        expect(figure.supply.label).toBe('vol-capped');
        expect(figure.netPerHour).toBeCloseTo(bound.perHour, 4);
        expect((await rowsOf(EYE)).join(' ')).toContain(`${formatKMB(bound.perHour)}/hr (vol-capped)`);
    });

    test('a volume measured after the hover fills in, on the same tooltip only', async () => {
        pool = { [EYE]: 960, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        const el = tooltip();
        await tooltipPrices.injectMultiActionProfitDisplay(el, EYE, 0);
        expect(rowsIn(el).join(' ')).not.toContain('capped');
        await vi.waitFor(() => expect(rowsIn(el).join(' ')).toContain('(buy-capped)'));
    });

    test('a pointer passing over items looks nothing up; only the one it rests on is measured', async () => {
        const lookups = window.Toolasha.Actions.marketLiquidity.dailyVolume;
        const el = tooltip();
        for (const [i, hrid] of [EYE, SWORD, EYE, SWORD].entries()) {
            el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
            el.dataset.pricesProcessedItem = `item ${i}`;
            await tooltipPrices.injectMultiActionProfitDisplay(el, hrid, 0);
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        const asked = new Set(lookups.mock.calls.map(([hrid]) => hrid));
        expect(asked).toContain(SWORD);
        expect(asked).not.toContain(EYE);
        expect(asked).not.toContain(CRATE);
    });

    test('ranked by the capped figure: a bigger hour the market cannot take does not lead', async () => {
        state.books[SWORD] = { ask: 10, bid: 9 };
        state.books[CHEESE] = { ask: 3000, bid: 2900 };
        volumes = { [SWORD]: 10_000_000, [CHEESE]: 10_000_000, [MILK]: 10_000_000, [ESSENCE]: 10_000_000 };
        const cheap = calculator.calculateAllProfits(SWORD);
        expect(cheap.coinify.profitPerHour).toBeGreaterThan(0);
        expect(cheap.decompose.profitPerHour).toBeGreaterThan(cheap.coinify.profitPerHour);
        expect((await rowsOf(SWORD))[0]).toContain('Decompose');

        volumes[CHEESE] = 1;
        const capped = boundResultHour(cheap.decompose).perHour;
        expect(capped).toBeGreaterThan(0);
        expect(capped).toBeLessThan(cheap.coinify.profitPerHour);
        const rows = await rowsOf(SWORD);
        expect(rows[0]).toContain('Coinify');
        expect(rows[1]).toContain('Decompose');
    });

    test('an enhanced input is held by the volume of its own level', () => {
        volumes = { [SWORD]: 10_000_000, [`${SWORD}+5`]: 960, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        const result = {
            profitPerHour: 1_000_000,
            actionsPerHour: 360,
            requirementCosts: [{ itemHrid: SWORD, enhancementLevel: 5, count: 1, price: 1000 }],
            dropRevenues: [],
        };
        const bound = boundResultHour(result);
        expect(bound.supply.label).toBe('buy-capped');
        expect(bound.perHour).toBeCloseTo((1_000_000 * 10) / 360, 3);
        volumes[`${SWORD}+5`] = 10_000_000;
        expect(boundResultHour(result).supply).toBeNull();
    });

    test('before a day is measured the input is left unbounded and says so', async () => {
        volumes = { [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        state.marketData = { [EYE]: { 0: { v: 0 } }, [GEM]: { 0: { v: 50 } } };
        const raw = transmute().profitPerHour;
        const unmeasured = await rowsOf(EYE);
        const open = `Transmute: ≥ ${formatKMB(raw)}/hr (volume not known yet)`;
        expect(unmeasured.join(' ')).toContain(open);
        expect(lookupTransmute().market.netPerHour).not.toBeNull();
        // With no history to ask, that stays the reading
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect((await rowsOf(EYE)).join(' ')).toContain(open);
        // With history, the measured day replaces it
        pool = { [EYE]: 10_000_000 };
        const el = tooltip();
        await tooltipPrices.injectMultiActionProfitDisplay(el, EYE, 0);
        await vi.waitFor(() => expect(rowsIn(el).join(' ')).toContain(`Transmute: ≥ ${formatKMB(raw)}/hr`));
    });

    test('nothing is looked up with the cap off', async () => {
        state.settings.profitCalc_liquidityCap = false;
        await rowsOf(EYE);
        expect(window.Toolasha.Actions.marketLiquidity.dailyVolume).not.toHaveBeenCalled();
    });
});

describe('the craft profit and "Instead of selling" per hour', () => {
    const craft = {
        itemHrid: GEM,
        itemName: 'Gem',
        itemsPerHour: 100,
        gourmetBonusItems: 0,
        profitPerHour: 1_000_000,
        profitPerDay: 24_000_000,
        profitPerAction: 10_000,
        itemPrice: { bid: 1, ask: 2 },
    };

    test('the craft figure is held to what it sells; the result itself is left alone', () => {
        volumes = { [GEM]: 240 };
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, craft);
        expect(el.textContent).toContain(`Net: ${formatKMB(25_000)}/hr (${formatKMB(600_000)}/day)vol-capped`);
        expect(craft.profitPerHour).toBe(1_000_000);
    });

    test('the craft figure fills in when its volume arrives', async () => {
        pool = { [GEM]: 240 };
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, craft);
        expect(el.textContent).toContain(`${formatKMB(1_000_000)}/hr`);
        await vi.waitFor(() => expect(el.textContent).toContain('vol-capped'));
        expect(el.querySelectorAll('.market-profit-injected')).toHaveLength(1);
    });

    test('an alchemy route says what holds its hourly gain', () => {
        volumes = { [EYE]: 960, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        const route = {
            actionType: 'transmute',
            valuePerUnit: 2000,
            margin: 1100,
            secondsPerUnit: 20,
            timeCostPerUnit: 0,
            result: transmute(),
        };
        const html = tooltipPrices.buildInsteadOfSellingHTML(900, [route]);
        const bound = boundResultHour(route.result, { perHour: (1100 * 3600) / 20 });
        expect(html).toContain(`+${formatKMB(bound.perHour)}/hr</span> (buy-capped)`);
        state.settings.profitCalc_liquidityCap = false;
        expect(tooltipPrices.buildInsteadOfSellingHTML(900, [route])).toContain(`+${formatKMB(198_000)}/hr</span> (`);
    });
});

describe('the Lookup\'s "Your choices" per hour', () => {
    const busy = () => {
        volumes = { [EYE]: 10_000_000, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
    };

    test('copies bought beyond your own are charged at the buy price, those a day of stock gives are not', () => {
        busy();
        const bought = lookupTransmute().market.netPerHour;
        const few = lookupTransmute(() => 2);
        const used = few.choices.actionsPerHour;
        // Hybrid: bought at the ask (1000), a held copy worth the ask after tax (960)
        const premium = 40;
        const atHeld = (few.choices.netPerAction * used).toFixed(0);
        expect(few.choices.buysCopies).toBe(true);
        expect(few.choices.netPerHour).toBeCloseTo(Number(atHeld) - premium * (used - 2 / 24), -1);
        expect(Math.abs(few.choices.netPerHour - bought)).toBeLessThan(premium);

        const stocked = lookupTransmute(() => 1_000_000).choices;
        expect(stocked.buysCopies).toBeUndefined();
        expect(stocked.netPerHour).toBeCloseTo(stocked.netPerAction * stocked.actionsPerHour, -1);
    });
});

describe('the Lookup\'s "Buy & sell" per hour', () => {
    test('counts your stock, so it reads as the tooltip does', () => {
        volumes = { [EYE]: 90, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        expect(lookupTransmute().market.supply.label).toBe('rarely sold');
        const held = lookupTransmute(() => 48).market;
        expect(held.supply.label).toBe('buy-capped');
        expect(held.netPerHour).toBeGreaterThan(0);
        expect(held.supply.pace).toBeCloseTo(sourceSupply(EYE, transmute().actionsPerHour, 48).pace, 6);
    });
});

describe('the Lookup\'s "Get it" and supply', () => {
    const OTHER = '/items/other';
    const getIt = (want = 100, heldOf = () => 0) => {
        state.game.itemDetailMap[OTHER] = { ...state.game.itemDetailMap[EYE], name: 'Other' };
        state.books[OTHER] = { ask: 1100, bid: 900 };
        const { askOf, sellOf } = lookupMarketPricing();
        return computeGetIt(GEM, {
            askOf,
            sellOf,
            modeOf: () => 'sell',
            getItemDetails: (hrid) => state.game.itemDetailMap[hrid],
            candidatesOf: itemCandidates,
            sources: [EYE, OTHER].map((sourceHrid) => ({ sourceHrid, actionType: 'transmute' })),
            want,
            heldOf,
            supplyOf: sourceSupply,
        });
    };

    test('a rarely sold source is marked and comes after one that can be had, cheaper as it is', () => {
        volumes = { [EYE]: 1, [OTHER]: 10_000_000 };
        const rows = getIt().rows;
        expect(rows.map((row) => row.sourceHrid)).toEqual([OTHER, EYE]);
        expect(rows[1].supply.label).toBe('rarely sold');
        expect(rows[0].supply).toBeUndefined();
        expect(rows[1].netSaved).toBeGreaterThan(rows[0].netSaved);
    });

    test('no mark where your copies cover the amount, and a busy source ranks by cost', () => {
        volumes = { [EYE]: 1, [OTHER]: 10_000_000 };
        expect(getIt(100, () => 100_000).rows.every((row) => !row.supply)).toBe(true);
        volumes = { [EYE]: 10_000_000, [OTHER]: 10_000_000 };
        expect(getIt().rows.map((row) => row.sourceHrid)).toEqual([EYE, OTHER]);
    });
});
