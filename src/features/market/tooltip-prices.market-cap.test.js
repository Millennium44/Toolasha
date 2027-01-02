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
    inventory: [],
    drinks: null,
    game: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key] ?? false,
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        isFeatureEnabled: () => false,
        onSettingChange: () => () => {},
        setSetting: (key, value) => (state.settings[key] = value),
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
        getInventory: () => state.inventory,
        getActionDrinkSlots: () => state.drinks ?? [],
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getMooPassBuffs: () => [],
        getCurrentCharacterGameMode: () => state.gameMode,
        getMarketItemValues: () => null,
        characterData: {},
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../inventory/inventory-badge-manager.js', () => ({
    default: {
        registerProvider: (_name, provide) => (state.badge = provide),
        unregisterProvider: () => {},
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
const { beatsSellingHourText, boundCraftRouteHour, boundHeldHour, boundResultHour, boundSellRouteHour } =
    await import('./alchemy-hour-bound.js');
const { default: bestItems } = await import('../alchemy/alchemy-best-items.js');
const { default: bulkSell } = await import('./bulk-sell-assistant.js');
const { default: dots } = await import('../inventory/transmute-dots.js');
const { rankAlchemyType } = await import('../alchemy/alchemy-rankings.js');
const { alchemyBeatsSelling } = await import('./transmute-beats-selling.js');
const { liveSellRoutes } = await import('./alchemy-instead-of-buying.js');
const { default: marketLiquidity } = await import('../planner/market-liquidity.js');
const { clearRetransmuteCaches } = await import('../../utils/retransmute-value.js');
const { formatKMB } = await import('../../utils/formatters.js');
const { default: selfUseWanted } = await import('./self-use-wanted.js');
const { installVolumeCapKey, uninstallVolumeCapKey } = await import('../../utils/volume-cap-key.js');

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
    state.inventory = [];
    state.drinks = null;
    state.settings = {
        itemTooltip_multiActionProfit: true,
        itemTooltip_instead: true,
        profitCalc_pricingMode: 'hybrid',
        profitCalc_liquidityCap: true,
        profitCalc_liquidityCapBuying: true,
        market_pooledHistory: true,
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

    test('V on the hovered tooltip lifts the buying limit in place, and a quick second press ends on off', async () => {
        volumes = { [EYE]: 960, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        const el = document.createElement('div');
        el.className = 'MuiTooltip-popper';
        el.innerHTML =
            '<div class="ItemTooltipText_itemTooltipText__x"><div class="ItemTooltipText_name__x">Eye</div></div>';
        document.body.appendChild(el);
        Object.assign(state.settings, {
            itemTooltip_alchemyInsteadOfBuying: true,
            itemTooltip_alchemyInsteadOfSelling: true,
        });
        installVolumeCapKey((element) => tooltipPrices.handleTooltip(element));
        const press = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
        const chipText = () => el.querySelector('.mwi-volume-cap-chip')?.textContent;

        await tooltipPrices.handleTooltip(el);
        expect(rowsIn(el).join(' ')).toContain('(buy-capped)');
        expect(chipText()).toBe('Volume cap: on (V)');

        press();
        await vi.waitFor(() => expect(rowsIn(el).join(' ')).toContain('Transmute'));
        expect(rowsIn(el).join(' ')).not.toContain('capped');
        expect(chipText()).toBe('Volume cap: selling only (V)');

        press();
        press();
        press();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(chipText()).toBe('Volume cap: selling only (V)');
        press();
        await vi.waitFor(() => expect(chipText()).toBe('Volume cap: off (V)'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(el.querySelectorAll('.market-multi-action-injected')).toHaveLength(1);
        expect(el.querySelectorAll('.mwi-volume-cap-chip')).toHaveLength(1);
        for (const section of ['.mwi-alchemy-instead', '.mwi-alchemy-instead-selling']) {
            expect(el.querySelectorAll(section).length).toBeLessThanOrEqual(1);
        }
        expect(el.textContent).not.toContain('capped');

        // The game reuses the popper: an item with nothing to show must not keep the chip, or V stays live
        el.querySelector('.ItemTooltipText_name__x').textContent = 'No Such Item';
        await tooltipPrices.handleTooltip(el);
        expect(chipText()).toBeUndefined();
        uninstallVolumeCapKey();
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

describe('a returned copy of the searched item, in "Your choices"', () => {
    const STOCK = () => 1_000_000;
    const choicesOf = ({ self = 'sell', gem = 'sell' } = {}) => {
        const { askOf, sellOf } = lookupMarketPricing();
        return computeUseIt(EYE, {
            askOf,
            sellOf,
            modeOf: (hrid) => (hrid === GEM ? gem : 'sell'),
            selfModeOf: () => self,
            goldPerHour: 1000,
            getItemDetails: (hrid) => state.game.itemDetailMap[hrid],
            candidatesOf: itemCandidates,
            actions: ['transmute'],
            supplyOf: sourceSupply,
            heldOf: STOCK,
        }).actions[0];
    };
    const eyeSoldOnce = (figure) => figure.soldItems.filter((hrid) => hrid === EYE).length;

    beforeEach(() => {
        state.game.itemDetailMap[EYE].alchemyDetail.transmuteDropTable = [
            { itemHrid: GEM, dropRate: 0.5, minCount: 1, maxCount: 1 },
            { itemHrid: EYE, dropRate: 0.5, minCount: 1, maxCount: 1 },
        ];
    });

    test('a sold one is held to what the market takes, however many are in stock', () => {
        volumes = { [EYE]: BUSY, [GEM]: BUSY, [ESSENCE]: BUSY };
        const open = choicesOf().choices;
        expect(open.supply).toBeUndefined();
        expect(eyeSoldOnce(open)).toBe(1);

        volumes[EYE] = 24;
        const { choices, market } = choicesOf();
        expect(choices.supply.label).toBe('vol-capped');
        expect(choices.supply.limit.itemHrid).toBe(EYE);
        expect(choices.supply.detail).toContain('Eye');
        expect(choices.netPerHour).toBeLessThan(open.netPerHour);
        // Buy & sell puts the returned copy back in, so it sells none
        expect(market.soldItems).not.toContain(EYE);
    });

    test.each(['keep', 'ignore'])('one on %s is not sold, so a thin market for it limits nothing', (self) => {
        volumes = { [EYE]: 24, [GEM]: BUSY, [ESSENCE]: BUSY };
        const { choices } = choicesOf({ self });
        expect(choices.soldItems).not.toContain(EYE);
        expect(choices.supply).toBeUndefined();
    });

    test('with no daily volume measured, a sold one says so', () => {
        volumes = { [GEM]: BUSY, [ESSENCE]: BUSY };
        expect(choicesOf().choices.supply.label).toContain('volume not known yet');
        expect(choicesOf({ self: 'keep' }).choices.supply).toBeUndefined();
    });

    test('sold as a returned copy and as what a retransmuted output turns into, it adds up', () => {
        state.game.itemDetailMap[GEM].alchemyDetail = {
            bulkMultiplier: 1,
            transmuteSuccessRate: 1,
            transmuteDropTable: [{ itemHrid: EYE, dropRate: 1, minCount: 8, maxCount: 8 }],
        };
        state.books[GEM] = { ask: 2000, bid: 1800 };
        // The gem's attempts sell the eyes they make rather than putting them round again, which would not settle
        const terms = calculator.calculateTransmuteAttemptTerms.bind(calculator);
        vi.spyOn(calculator, 'calculateTransmuteAttemptTerms').mockImplementation((hrid, ...rest) =>
            hrid === EYE ? null : terms(hrid, ...rest)
        );
        state.settings.alchemy_retransmute = true;
        state.settings.actionPanel_craftingPlanGoldPerHour = 1000;
        volumes = { [GEM]: BUSY, [ESSENCE]: BUSY };
        const limited = (modes, volume) => {
            volumes[EYE] = volume;
            return choicesOf(modes).choices.supply?.label === 'vol-capped';
        };
        /** The smallest daily volume that takes everything these choices sell */
        const enough = (modes) => {
            let [low, high] = [1, BUSY];
            while (high - low > 1) {
                const mid = Math.floor((low + high) / 2);
                if (limited(modes, mid)) low = mid;
                else high = mid;
            }
            return high;
        };
        const retransmutedOnly = { self: 'keep', gem: 'retransmute' };
        const both = { self: 'sell', gem: 'retransmute' };
        expect(choicesOf(retransmutedOnly).choices.soldItems).toContain(EYE);
        // A volume that takes the retransmuted copies alone does not take the returned ones too
        const alone = enough(retransmutedOnly);
        expect(enough(both)).toBeGreaterThan(alone);
        expect(limited(retransmutedOnly, alone)).toBe(false);
        expect(limited(both, alone)).toBe(true);
        expect(eyeSoldOnce(choicesOf(both).choices)).toBe(1);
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

const stack = (itemHrid, count, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: '/item_locations/inventory',
});
const GOLD = 'actionPanel_craftingPlanGoldPerHour';

describe('"Instead of selling", the dot and the Bulk Sell hint', () => {
    // A priced crate, so no figure is partial (a partial one gets no dot at all)
    beforeEach(() => {
        state.books[CRATE] = { ask: 100, bid: 90 };
    });
    const busy = () => {
        volumes = { [EYE]: 10_000_000, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
    };
    const route = () => {
        clearInsteadCache();
        state.settings[GOLD] = 1000;
        return liveSellRoutes(EYE).routes.find((one) => one.actionType === 'transmute');
    };
    const section = async () => {
        const el = tooltip();
        await tooltipPrices.injectInsteadOfSellingDisplay(el, EYE, 'Eye');
        return el.querySelector('[data-selling-action="transmute"]');
    };
    const full = (one) => (one.margin * 3600) / one.secondsPerUnit;

    test('copies beyond your own are charged at the buy price; a stack is not, enhanced copies do not count', async () => {
        busy();
        const one = route();
        const premium = 1000 - one.sellValue;
        const used = 3600 / one.secondsPerUnit;
        const bought = boundSellRouteHour(EYE, one);
        expect(premium).toBeGreaterThan(0);
        expect(bought.perHour).toBeCloseTo(full(one) - premium * used, -1);
        const line = await section();
        expect(line.textContent).toContain(`+${formatKMB(bought.perHour)}/hr over your gold rate`);
        expect(line.title).toContain('charged at your buy price');

        state.inventory = [stack(EYE, 1_000_000, 5)];
        expect(boundSellRouteHour(EYE, one).perHour).toBeCloseTo(bought.perHour, 3);
        state.inventory = [stack(EYE, 1_000_000)];
        expect(boundSellRouteHour(EYE, one)).toMatchObject({ buysCopies: false, supply: null });
        expect(boundSellRouteHour(EYE, one).perHour).toBeCloseTo(full(one), 3);
    });

    test('the dot and the hint read the tooltip figure and word, and ask the history for nothing', async () => {
        volumes = { [EYE]: 960, [GEM]: 10_000_000, [ESSENCE]: 10_000_000 };
        const one = route();
        const win = alchemyBeatsSelling(EYE);
        expect(win.gainPerHour).toBeCloseTo(full(one), 3);
        const shown = boundSellRouteHour(EYE, one);
        expect(shown.supply.label).toBe('buy-capped');
        const text = beatsSellingHourText(EYE, win);
        expect(text).toBe(
            `Transmuting beats selling: +${formatKMB(shown.perHour)}/hr over your gold rate (buy-capped)`
        );
        expect(window.Toolasha.Actions.marketLiquidity.dailyVolume).not.toHaveBeenCalled();
        const line = await section();
        expect(line.textContent).toContain(`+${formatKMB(shown.perHour)}/hr over your gold rate`);

        volumes[EYE] = 1;
        expect(beatsSellingHourText(EYE, win)).toBe('Transmuting beats selling (rarely sold)');
        expect((await section()).textContent).not.toContain('/hr');

        delete volumes[EYE];
        state.marketData = { [EYE]: { 0: { v: 0 } }, [GEM]: { 0: { v: 5 } } };
        expect(beatsSellingHourText(EYE, win)).toContain('(volume not known yet)');
    });

    test('with the setting off nothing is capped or marked; an Iron Cow gets no line at all', () => {
        volumes = { [EYE]: 1 };
        state.settings.profitCalc_liquidityCap = false;
        const one = route();
        state.inventory = [stack(EYE, 1_000_000)];
        expect(boundSellRouteHour(EYE, one).supply).toBeNull();
        expect(beatsSellingHourText(EYE, alchemyBeatsSelling(EYE))).not.toContain('(');
        state.settings.profitCalc_liquidityCap = true;
        state.gameMode = 'ironcow';
        expect(alchemyBeatsSelling(EYE)).toBeNull();
        expect(boundSellRouteHour(EYE, one).supply).toBeNull();
    });
});

describe('with no limit, no copy is assumed bought', () => {
    beforeEach(() => {
        state.books[CRATE] = { ask: 100, bid: 90 };
        state.settings[GOLD] = 1000;
        vi.spyOn(selfUseWanted, 'getSet').mockImplementation(
            async () => new Set(Object.keys(state.game.itemDetailMap))
        );
    });

    test.each(['setting off', 'Iron Cow'])('%s: nothing held reads the full figure everywhere', async (how) => {
        if (how === 'Iron Cow') state.gameMode = 'ironcow';
        else state.settings.profitCalc_liquidityCap = false;
        const choices = lookupTransmute().choices;
        expect(choices.buysCopies).toBeUndefined();
        expect(choices.netPerHour).toBeCloseTo(choices.netPerAction * choices.actionsPerHour, -1);
        state.settings.itemTooltip_selfUseAlchemy = true;
        const rows = await rowsOf(EYE);
        expect(rows.find((row) => row.includes('Transmute held item'))).toContain(
            `${formatKMB(choices.netPerHour)}/hr`
        );
        clearInsteadCache();
        const one = liveSellRoutes(EYE).routes.find((route) => route.actionType === 'transmute');
        const full = (one.margin * 3600) / one.secondsPerUnit;
        expect(boundSellRouteHour(EYE, one)).toMatchObject({ buysCopies: false, supply: null });
        expect(boundSellRouteHour(EYE, one).perHour).toBeCloseTo(full, 3);
    });
});

describe('a self-use item that is made', () => {
    const BLADE = '/items/blade';

    test('is not held to what the market supplies of it, only by what the outputs sell', async () => {
        state.game.itemDetailMap[BLADE] = {
            name: 'Blade',
            isTradable: true,
            equipmentDetail: {},
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: CHEESE, count: 6 }] },
        };
        state.books[BLADE] = { ask: 1000, bid: 900 };
        state.books[CRATE] = { ask: 100, bid: 90 };
        state.settings.itemTooltip_selfUseAlchemy = true;
        vi.spyOn(selfUseWanted, 'getSet').mockImplementation(
            async () => new Set(Object.keys(state.game.itemDetailMap))
        );
        vi.spyOn(tooltipPrices, 'selfUseCostSources').mockResolvedValue({ make: 10, buy: 1000 });
        volumes = { [BLADE]: 1, [CHEESE]: 10_000_000, [ESSENCE]: 10_000_000 };
        const line = async () => (await rowsOf(BLADE)).find((row) => row.startsWith('• Decompose (self-use'));
        expect(await line()).toContain('/hr');
        expect(await line()).not.toMatch(/capped|rarely|not known/);
        volumes[CHEESE] = 960;
        expect(await line()).toContain('(vol-capped)');
    });
});

describe('the craft dot per hour', () => {
    const route = (over = {}) => ({
        kind: 'craft',
        productHrid: SWORD,
        level: 0,
        productSale: 900,
        heldUnitsPerProduct: 2,
        secondsPerProduct: 36,
        ...over,
    });

    test('is held by the product it sells, at its own level, and by the item it uses', () => {
        volumes = { [EYE]: 10_000_000, [SWORD]: 960, [`${SWORD}+5`]: 10_000_000 };
        expect(boundCraftRouteHour(EYE, route(), 36_000)).toEqual({ perHour: 3600, label: 'vol-capped' });
        expect(boundCraftRouteHour(EYE, route({ level: 5 }), 36_000)).toEqual({ perHour: 36_000, label: '' });
        volumes[EYE] = 1;
        expect(boundCraftRouteHour(EYE, route({ level: 5 }), 36_000)).toEqual({ perHour: null, label: 'rarely sold' });
        state.inventory = [stack(EYE, 1_000_000)];
        expect(boundCraftRouteHour(EYE, route({ level: 5 }), 36_000).perHour).toBe(36_000);
    });

    test('is left alone with the setting off or for an Iron Cow', () => {
        volumes = { [EYE]: 1, [SWORD]: 1 };
        state.settings.profitCalc_liquidityCap = false;
        expect(boundCraftRouteHour(EYE, route(), 36_000)).toEqual({ perHour: 36_000, label: '' });
        state.settings.profitCalc_liquidityCap = true;
        state.gameMode = 'ironcow';
        expect(boundCraftRouteHour(EYE, route(), 36_000)).toEqual({ perHour: 36_000, label: '' });
    });
});

describe('the self-use lines per hour', () => {
    const BLADE = '/items/blade';
    const busy = () => {
        volumes = Object.fromEntries([EYE, GEM, ESSENCE, SWORD, CHEESE, MILK, BLADE].map((h) => [h, 10_000_000]));
    };
    beforeEach(() => {
        // Marked means sold: every output goes to the market
        vi.spyOn(selfUseWanted, 'getSet').mockImplementation(
            async () => new Set(Object.keys(state.game.itemDetailMap))
        );
        state.books[CRATE] = { ask: 100, bid: 90 };
    });
    const selfLines = async (hrid) => {
        state.settings.itemTooltip_selfUseAlchemy = true;
        const el = tooltip();
        await tooltipPrices.injectMultiActionProfitDisplay(el, hrid, 0);
        return rowsIn(el).filter((row) => /self-use/.test(row));
    };
    const held = async () => (await selfLines(EYE)).find((row) => row.includes('Transmute held item'));

    test('"Transmute held item" reads what the Lookup\'s "Your choices" reads, held stack or not', async () => {
        busy();
        for (const count of [0, 3, 1_000_000]) {
            state.inventory = count ? [stack(EYE, count)] : [];
            const choices = lookupTransmute(() => count).choices;
            expect(await held()).toContain(`${formatKMB(choices.netPerHour)}/hr`);
        }
        volumes[EYE] = 960;
        state.inventory = [];
        const slow = lookupTransmute().choices;
        expect(slow.supply.label).toBe('buy-capped');
        expect(await held()).toContain(`${formatKMB(slow.netPerHour)}/hr (buy-capped)`);
        volumes[EYE] = 1;
        expect(await held()).toContain('rarely sold');
        expect(await held()).not.toContain('/hr');
        state.settings.profitCalc_liquidityCap = false;
        expect(await held()).toContain('/hr');
        expect(await held()).not.toContain('rarely');
    });

    test('the decompose and full chain lines are held too, and not for an Iron Cow', async () => {
        state.game.itemDetailMap[SWORD].equipmentDetail = {};
        state.game.itemDetailMap[BLADE] = {
            name: 'Blade',
            isTradable: true,
            equipmentDetail: {},
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: SWORD, count: 1 }] },
        };
        state.books[BLADE] = { ask: 100, bid: 90 };
        busy();
        volumes[CHEESE] = 960;
        const slow = await selfLines(BLADE);
        expect(slow.find((row) => row.startsWith('• Full decompose chain'))).toContain('(vol-capped)');
        volumes[BLADE] = 1;
        const rare = await selfLines(BLADE);
        expect(rare.find((row) => row.startsWith('• Decompose'))).toContain('rarely sold');
        expect(rare.find((row) => row.startsWith('• Decompose'))).not.toContain('/hr');
        state.gameMode = 'ironcow';
        expect((await selfLines(BLADE)).join(' ')).not.toMatch(/capped|rarely/);
    });
});

// The fetching cap reads volumes through this, which otherwise calls the module's own lookup
const lookupSellThrottle = () => {
    window.Toolasha.Actions.marketLiquidity.sellThrottle = async (sells, raw, pace) =>
        marketLiquidity.boundPace(
            raw,
            sells.map((sold) => {
                const volume = volumeOf(sold.itemHrid, sold.enhancementLevel);
                const allowed = volume ? marketLiquidity.absorbablePerHour(volume) : Infinity;
                return { sold, volume, share: Math.min(1, allowed / sold.unitsPerHour) };
            }),
            pace
        );
};

const PRIME = '/items/prime_catalyst';
const CATALYST = '/items/catalyst_of_transmutation';
const BUSY = 10_000_000;

/** Both transmutation catalysts on the market, so a run has one to take and another to fall back on */
const addCatalysts = () => {
    state.game.itemDetailMap[PRIME] = { name: 'Prime Catalyst', isTradable: true };
    state.game.itemDetailMap[CATALYST] = { name: 'Catalyst of Transmutation', isTradable: true };
    state.books[PRIME] = { ask: 100, bid: 90 };
    state.books[CATALYST] = { ask: 100, bid: 90 };
};
const allBusy = () =>
    (volumes = { [EYE]: BUSY, [GEM]: BUSY, [ESSENCE]: BUSY, [PRIME]: BUSY, [CATALYST]: BUSY, [SWORD]: BUSY });
const plainCatalysts = () => new Set([calculator.calculateAllProfits(EYE).transmute.winningCatalystHrid]);

describe('V redraws the item that is hovered, not one named by an injected icon', () => {
    const SPRITE = '/static/media/items_sprite.abc.svg';
    const TEA = '/items/catalytic_tea';
    const name = (text) =>
        `<div class="ItemTooltipText_itemTooltipText__x"><div class="ItemTooltipText_name__x">${text}</div></div>`;

    test.each([
        ['a plain item', name('Eye'), '1.00K / 900'],
        ['an enhanced item', name('Cheese Sword +5'), '7.00K / 6.00K'],
        [
            'a collection tooltip',
            '<div class="Collection_tooltipContent__x"><div class="Collection_name__x">Eye</div></div>',
            '1.00K / 900',
        ],
        [
            'a translated name beside the game icon',
            name(`<svg><use href="${SPRITE}#eye"></use></svg>Auge`),
            '1.00K / 900',
        ],
    ])('%s', async (_label, html, ask) => {
        // An icon already on the page, which is where the tooltip's catalyst and tea icons take their sheet from
        document.body.innerHTML = `<svg><use href="${SPRITE}#coin"></use></svg>`;
        for (const type of ['coinification', 'decomposition', 'transmutation']) {
            const hrid = `/items/catalyst_of_${type}`;
            state.game.itemDetailMap[hrid] = {
                name: `Catalyst Of ${type}`,
                isTradable: true,
                sellPrice: 5,
                alchemyDetail: { bulkMultiplier: 1, isCoinifiable: true },
            };
            state.books[hrid] = { ask: 20, bid: 10 };
        }
        state.game.itemDetailMap[TEA] = {
            name: 'Catalytic Tea',
            isTradable: true,
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/alchemy_success', ratioBoost: 0.05 }] },
        };
        state.books[TEA] = { ask: 2, bid: 1 };
        state.books[`${SWORD}+5`] = { ask: 7000, bid: 6000 };
        state.drinks = [{ itemHrid: TEA }];
        state.inventory = [{ itemHrid: TEA, count: 10 }];
        volumes = new Proxy({}, { get: () => BUSY });
        Object.assign(state.settings, { itemTooltip_prices: true });

        const el = document.createElement('div');
        el.className = 'MuiTooltip-popper';
        el.innerHTML = html;
        document.body.appendChild(el);
        installVolumeCapKey((element) => tooltipPrices.handleTooltip(element));
        const shown = () => ({
            price: [...el.querySelectorAll('.market-price-injected')].map((node) => node.textContent),
            alchemy: [...el.querySelectorAll('.market-multi-action-injected')].map((node) => node.textContent),
        });

        await tooltipPrices.handleTooltip(el);
        const first = shown();
        expect(first.price).toHaveLength(1);
        expect(first.price[0]).toContain(ask);
        const icons = [...el.querySelectorAll('.market-multi-action-injected use')].map(
            (use) => use.getAttribute('href').split('#')[1]
        );
        expect(icons).toContain('catalytic_tea');
        expect(icons.some((icon) => icon.startsWith('catalyst_of_'))).toBe(true);

        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(shown()).toEqual(first);
        expect(el.querySelectorAll('.mwi-volume-cap-chip')).toHaveLength(1);
        uninstallVolumeCapKey();
    });
});

describe('a bought copy that costs less than a held one is worth', () => {
    beforeEach(() => {
        // Marked means sold: every output goes to the market, as "Your choices" is asked to here
        vi.spyOn(selfUseWanted, 'getSet').mockImplementation(
            async () => new Set(Object.keys(state.game.itemDetailMap))
        );
    });
    const selfUse = async () => {
        const el = tooltip();
        await tooltipPrices.injectMultiActionProfitDisplay(el, EYE, 0);
        return rowsIn(el).find((row) => row.includes('Transmute held item'));
    };
    for (const mode of ['conservative', 'hybrid', 'optimistic', 'patientBuy']) {
        // eslint-disable-next-line no-loop-func
        test(`adds nothing to any hourly figure (${mode})`, async () => {
            allBusy();
            state.books[CRATE] = { ask: 1000, bid: 900 };
            volumes[CRATE] = BUSY;
            state.settings.profitCalc_pricingMode = mode;
            state.settings.itemTooltip_selfUseAlchemy = true;
            state.settings.actionPanel_craftingPlanGoldPerHour = 1000;
            // A spread far over the tax: a buy order costs much less than a held copy sells for
            state.books[EYE] = { ask: 1500, bid: 900 };

            const choices = lookupTransmute(() => 2).choices;
            expect(choices.netPerHour).toBeLessThanOrEqual(choices.netPerAction * choices.actionsPerHour + 1e-6);
            expect(boundResultHour(transmute()).perHour).toBeLessThanOrEqual(transmute().profitPerHour + 1e-6);
            expect(await selfUse()).toContain(`${formatKMB(choices.netPerHour)}/hr`);

            // "Instead of selling", which the dot and the Bulk Sell hint repeat
            const route = liveSellRoutes(EYE).routes.find((one) => one.actionType === 'transmute');
            const full = (route.margin * 3600) / route.secondsPerUnit;
            const sold = boundSellRouteHour(EYE, route).perHour;
            expect(sold).toBeLessThanOrEqual(full + 1e-6);
            expect(beatsSellingHourText(EYE, alchemyBeatsSelling(EYE))).toContain(`+${formatKMB(sold)}/hr`);
            // Buy orders under what a held copy sells for: the copies bought cost nothing extra
            if (mode === 'optimistic') expect(sold).toBeCloseTo(full, 4);
        });
    }

    test('leaves a losing figure as it was', () => {
        state.books[EYE] = { ask: 1500, bid: 900 };
        const bound = boundHeldHour({ full: -1800, premium: -570, copies: 10, itemHrid: EYE, used: 10, held: 2 });
        expect(bound.perHour).toBe(-1800);
    });
});

describe('the self-use line and "Your choices" on a thin catalyst', () => {
    beforeEach(() => {
        // Marked means sold: every output goes to the market, as "Your choices" is asked to here
        vi.spyOn(selfUseWanted, 'getSet').mockImplementation(
            async () => new Set(Object.keys(state.game.itemDetailMap))
        );
    });
    test('read the same hour', async () => {
        addCatalysts();
        allBusy();
        state.books[CRATE] = { ask: 1000, bid: 900 };
        volumes[CRATE] = BUSY;
        state.settings.itemTooltip_selfUseAlchemy = true;
        const [used] = plainCatalysts();
        volumes[used] = 24;
        const choices = lookupTransmute().choices;
        const el = tooltip();
        await tooltipPrices.injectMultiActionProfitDisplay(el, EYE, 0);
        const row = [...el.querySelectorAll('.market-multi-action-injected div')].find(
            (div) => !div.querySelector('div') && div.textContent.includes('Transmute held item')
        );
        expect(row.textContent).toContain(`${formatKMB(choices.netPerHour)}/hr`);
        expect(row.title).toContain('too little');
    });
});

describe('held copies on a run a thin output slows', () => {
    beforeEach(() => {
        vi.spyOn(selfUseWanted, 'getSet').mockImplementation(
            async () => new Set(Object.keys(state.game.itemDetailMap))
        );
    });

    test('are used first at the slow pace: the self-use line and "Your choices" charge no bought copy', async () => {
        allBusy();
        state.books[CRATE] = { ask: 1000, bid: 900 };
        volumes[CRATE] = BUSY;
        volumes[GEM] = 240;
        state.settings.profitCalc_pricingMode = 'conservative';
        state.settings.itemTooltip_selfUseAlchemy = true;
        state.inventory = [stack(EYE, 240)];
        const choices = lookupTransmute(() => 240).choices;
        expect(choices.supply.label).toBe('vol-capped');
        expect(choices.buysCopies).toBeUndefined();
        expect(choices.netPerHour).toBeCloseTo(choices.netPerAction * choices.actionsPerHour * choices.supply.pace, 4);
        const el = tooltip();
        await tooltipPrices.injectMultiActionProfitDisplay(el, EYE, 0);
        const row = rowsIn(el).find((text) => text.includes('Transmute held item'));
        expect(row).toContain(`${formatKMB(choices.netPerHour)}/hr (vol-capped)`);
    });
});

describe('an unmeasured catalyst', () => {
    test('marks the hour it is part of', () => {
        addCatalysts();
        volumes = { [EYE]: BUSY, [GEM]: BUSY, [ESSENCE]: BUSY };
        expect(transmute().winningCatalystHrid).toBeTruthy();
        expect(boundResultHour(transmute()).supply.label).toBe('volume not known yet');
    });
});

describe('a catalyst the market cannot supply', () => {
    const thin = () => {
        addCatalysts();
        allBusy();
        const [used] = plainCatalysts();
        volumes[used] = 24;
        return used;
    };

    test('is swapped on the tooltip row, in the Lookup and on the selling route, and the hover says so', async () => {
        const used = thin();
        const limited = boundResultHour(transmute()).perHour;
        const rows = await rowsOf(EYE);
        const row = [...document.querySelectorAll('.market-multi-action-injected div')].find(
            (div) => !div.querySelector('div') && div.textContent.startsWith('• Transmute:')
        );
        expect(row.title).toContain(`the market supplies too little ${state.game.itemDetailMap[used].name}`);
        expect(row.innerHTML).not.toContain(`#${used.split('/').pop()}`);
        expect(rows.join(' ')).not.toContain(`${formatKMB(limited)}/hr`);

        const figure = lookupTransmute().market;
        expect(figure.result.winningCatalystHrid).not.toBe(used);
        expect(figure.netPerHour).toBeGreaterThan(limited);
        expect(figure.catalystNote).toContain('too little');

        const route = liveSellRoutes(EYE).routes.find((one) => one.actionType === 'transmute');
        const sold = boundSellRouteHour(EYE, route);
        expect(sold.route.result.winningCatalystHrid).not.toBe(used);
        expect(sold.instead).toBe(used);
    });

    test('is not swapped for one nobody has measured', () => {
        const used = thin();
        for (const hrid of [PRIME, CATALYST]) if (hrid !== used) delete volumes[hrid];
        const figure = lookupTransmute().market;
        expect(figure.result.winningCatalystHrid).not.toBe(used === PRIME ? CATALYST : PRIME);
    });
});

describe('an unmeasured output, and the price history off', () => {
    test('marks the figure, and no mark or request with the history off', async () => {
        volumes = { [EYE]: BUSY, [ESSENCE]: BUSY };
        expect(boundResultHour(transmute()).supply.label).toBe('volume not known yet');
        state.settings.market_pooledHistory = false;
        expect(boundResultHour(transmute()).supply).toBeNull();
    });

    test('a failing volume server is asked once a hover, not in a loop', async () => {
        const asked = window.Toolasha.Actions.marketLiquidity.dailyVolume;
        asked.mockImplementation(async () => {
            throw new Error('server down');
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const el = tooltip();
        await tooltipPrices.injectMultiActionProfitDisplay(el, EYE, 0);
        await new Promise((resolve) => setTimeout(resolve, 600));
        const perItem = asked.mock.calls.map(([hrid]) => hrid);
        expect(perItem).toEqual([...new Set(perItem)]);
        expect(rowsIn(el).join(' ')).toContain('volume not known yet');
    });
});

describe('a run slowed by its input', () => {
    test('pays the shop premium only on what it still buys', () => {
        volumes = { [GEM]: 240 };
        const bound = boundHeldHour({
            full: 1000,
            itemHrid: EYE,
            used: 360,
            copies: 360,
            sells: [],
            buys: [{ itemHrid: GEM, unitsPerHour: 360, shopExtraPerHour: 100, held: 0 }],
            supplyOf: () => ({ pace: 0.5, rare: false, label: 'buy-capped', detail: 'slow' }),
        });
        // Half pace: 500 an hour, less half the premium for the units the shop makes up
        expect(bound.perHour).toBeCloseTo(450, 6);
    });
});

describe('crushed philosopher’s stone, as seen live', () => {
    const STONE = '/items/philosophers_stone';
    const CRUSHED = '/items/crushed_philosophers_stone';
    const craftsPerHour = 1498;
    const data = {
        itemHrid: CRUSHED,
        itemName: "Crushed Philosopher's Stone",
        actionsPerHour: craftsPerHour,
        itemsPerHour: craftsPerHour * 250,
        outputAmount: 250,
        gourmetBonusItems: 0,
        profitPerHour: craftsPerHour * 4_900_000,
        profitPerDay: craftsPerHour * 4_900_000 * 24,
        profitPerAction: 4_900_000,
        itemPrice: { bid: 1_734_000, ask: 1_864_000 },
    };
    beforeEach(() => {
        state.game.itemDetailMap[CRUSHED] = { name: data.itemName, isTradable: true };
        state.game.itemDetailMap[STONE] = { name: "Philosopher's Stone", isTradable: true };
    });

    test('Net per hour and per day are held to the 250 outputs a craft', () => {
        volumes = { [CRUSHED]: 7200, [STONE]: 120 };
        const share = marketLiquidity.absorbablePerHour(volumeOf(CRUSHED)) / data.itemsPerHour;
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, data);
        const perHour = data.profitPerHour * share;
        expect(el.textContent).toContain(`Net: ${formatKMB(perHour)}/hr (${formatKMB(perHour * 24)}/day)vol-capped`);
        const stoneShare = marketLiquidity.absorbablePerHour(volumeOf(STONE)) / (0.888 * craftsPerHour);
        // The stone's own trade (1.25 an hour here) does not bind: the output is held far tighter
        expect(stoneShare).toBeGreaterThan(share);
    });

    test('the detailed Profit line reads the same hour and day', () => {
        volumes = { [CRUSHED]: 7200 };
        const share = marketLiquidity.absorbablePerHour(volumeOf(CRUSHED)) / data.itemsPerHour;
        state.settings.itemTooltip_detailedProfit = true;
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, data);
        const perHour = data.profitPerHour * share;
        expect(el.textContent).toContain(`${formatKMB(perHour)}/hour, ${formatKMB(perHour * 24)}/day`);
    });

    test('says so where its volume is not known yet', () => {
        volumes = {};
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, data, false, [], null, false);
        expect(el.textContent).toContain('(volume not known yet)');
    });
});

/** The hourly figure each surface prints for the Eye's transmute, through its own entry point */
async function surfaces() {
    const row = (await rowsOf(EYE)).find((text) => text.startsWith('• Transmute:'));
    const lookup = lookupTransmute();
    const ranked = rankAlchemyType('transmute').filter((entry) => entry.itemHrid === EYE);
    const [best] = await bestItems.withLiquidityCaps(ranked);

    const selling = [...document.querySelectorAll('[data-selling-action="transmute"]')];
    selling.forEach((node) => node.remove());
    const host = document.createElement('div');
    host.innerHTML = tooltipPrices.buildInsteadOfSellingHTML(
        liveSellRoutes(EYE).sellValue,
        liveSellRoutes(EYE).routes,
        false,
        null,
        EYE
    );
    const instead = host.querySelector('[data-selling-action="transmute"]')?.textContent ?? '';

    state.settings.inventory_transmuteDots = true;
    const tile = document.createElement('div');
    tile.className = 'Item_itemContainer__x';
    tile.innerHTML = '<svg><use href="/sprite.svg#eye"></use></svg>';
    const grid = document.createElement('div');
    grid.className = 'Inventory_items__z';
    grid.appendChild(tile);
    document.body.appendChild(grid);
    dots.initialize();
    state.badge(tile);
    await new Promise((resolve) => setTimeout(resolve, 800));
    state.badge(tile);
    const dot = tile.querySelector('.toolasha-transmute-dot');
    dot?.dispatchEvent(new Event('pointerenter'));
    const dotTitle = dot?.title ?? '';
    dots.cleanup();
    grid.remove();

    state.settings.market_bulkSellTransmuteHint = true;
    bulkSell.current = { itemHrid: EYE, enhancementLevel: 0, count: 1 };
    bulkSell.state = 'preparing';
    bulkSell._transmuteHintMemo = null;
    const hint = bulkSell._transmuteHint();
    bulkSell.current = null;
    bulkSell.state = 'idle';

    const perHour = (text, pattern) => text.match(pattern)?.[1] ?? text;
    return {
        text: [row, instead, dotTitle, hint].join(' '),
        profit: {
            tooltip: perHour(row ?? '', /([-\d.]+[KMB]?)\/hr/),
            lookup: formatKMB(lookup.market.netPerHour),
            bestItems: formatKMB(best.profitPerHour),
        },
        selling: {
            tooltip: perHour(instead, /\+([\d.]+[KMB]?)\/hr/),
            dot: perHour(dotTitle, /\+([\d.]+[KMB]?)\/hr/),
            bulkSell: perHour(hint, /\+([\d.]+[KMB]?)\/hr/),
        },
    };
}

describe('every surface reads the same hour', () => {
    const scenarios = {
        'a busy item': () => {},
        'a wide spread, bought copies worth less than held': () => {
            state.settings.profitCalc_pricingMode = 'optimistic';
            state.books[EYE] = { ask: 1500, bid: 900 };
        },
        'a failing volume server': () => {
            volumes = {};
            window.Toolasha.Actions.marketLiquidity.dailyVolume.mockImplementation(async () => {
                throw new Error('server down');
            });
            vi.spyOn(console, 'error').mockImplementation(() => {});
        },
        'price history off': () => {
            volumes = {};
            state.settings.market_pooledHistory = false;
        },
        'a slow input': () => (volumes[EYE] = 960),
        'a slow output': () => (volumes[GEM] = 240),
        'held copies on a slow output': () => {
            volumes[GEM] = 240;
            state.settings.profitCalc_pricingMode = 'conservative';
            state.inventory = [stack(EYE, 240)];
        },
        'a thin catalyst': () => {
            const [used] = plainCatalysts();
            volumes[used] = 24;
        },
    };
    for (const [name, arrange] of Object.entries(scenarios)) {
        // eslint-disable-next-line no-loop-func
        test(name, async () => {
            addCatalysts();
            allBusy();
            state.books[CRATE] = { ask: 1000, bid: 900 };
            volumes[CRATE] = BUSY;
            state.settings.actionPanel_craftingPlanGoldPerHour = 1000;
            lookupSellThrottle();
            arrange();
            const found = await surfaces();
            if (name === 'price history off') {
                // Nothing on screen asks for a volume: Best Items' own fetch is answered without a request
                window.Toolasha.Actions.marketLiquidity.dailyVolume.mockClear();
                await rowsOf(EYE);
                await new Promise((resolve) => setTimeout(resolve, 400));
                expect(window.Toolasha.Actions.marketLiquidity.dailyVolume).not.toHaveBeenCalled();
                expect(found.text).not.toContain('not known yet');
            }
            expect(new Set(Object.values(found.profit)).size).toBe(1);
            expect(new Set(Object.values(found.selling)).size).toBe(1);
            if (name === 'held copies on a slow output') {
                // Held copies cover the slow pace: the three read the route's own margin, no bought copy charged
                const route = liveSellRoutes(EYE).routes.find((one) => one.actionType === 'transmute');
                const sold = boundSellRouteHour(EYE, route);
                expect(sold.buysCopies).toBe(false);
                expect(sold.perHour).toBeCloseTo(((route.margin * 3600) / route.secondsPerUnit) * sold.pace, 4);
                expect(found.selling.dot).toBe(formatKMB(sold.perHour));
            }
        });
    }
});

describe('the bought-copy charge at the pace the run ends at', () => {
    test('is worked out again when a catalyst slows the run, not scaled with the profit', () => {
        // 100 copies an hour, 240 held (10 an hour of a day), 50 more for a bought one, the catalyst at a tenth
        state.game.itemDetailMap[PRIME] = { name: 'Prime Catalyst', isTradable: true };
        volumes = { [PRIME]: 960 };
        const bound = boundHeldHour({
            full: 10_000,
            premium: 50,
            copies: 100,
            held: 240,
            itemHrid: EYE,
            used: 100,
            buys: [{ itemHrid: PRIME, unitsPerHour: 100, held: 0 }],
            supplyOf: null,
        });
        expect(bound.perHour).toBeCloseTo(1000, 6);
        expect(bound.buysCopies).toBe(false);
    });

    test('is found even where full speed would be a loss', () => {
        state.game.itemDetailMap[PRIME] = { name: 'Prime Catalyst', isTradable: true };
        volumes = { [PRIME]: 960 };
        const bound = boundHeldHour({
            full: 10_000,
            premium: 150,
            copies: 100,
            held: 240,
            itemHrid: EYE,
            used: 100,
            buys: [{ itemHrid: PRIME, unitsPerHour: 100, held: 0 }],
            supplyOf: null,
        });
        expect(bound.perHour).toBeCloseTo(1000, 6);
        expect(bound.supply.label).toBe('buy-capped');
    });
});

describe('a by-product the market will not take, on a run with bought copies', () => {
    // 100 copies an hour, 50 more for a bought one, and 2,000 an hour of a coproduct that does not trade: the run
    // is not slowed by it, so it buys as many copies as before and only loses the coproduct's sale
    const run = (extra = {}) =>
        boundHeldHour({
            full: 10_000,
            premium: 50,
            copies: 100,
            used: 100,
            held: 0,
            itemHrid: EYE,
            sells: [{ itemHrid: CHEESE, unitsPerHour: 10, revenuePerHour: 2000 }],
            supplyOf: null,
            ...extra,
        });
    beforeEach(() => {
        volumes = { [CHEESE]: 0 };
        state.game.itemDetailMap[PRIME] = { name: 'Prime Catalyst', isTradable: true };
    });

    test('charges every bought copy and takes the lost sale off', () => {
        const bound = run();
        expect(bound.perHour).toBeCloseTo(3000, 6);
        expect(bound.supply.pace).toBe(1);
        expect(bound.supply.label).toBe('vol-capped');
        expect(bound.buysCopies).toBe(true);
    });

    test('charges only the copies a day of stock does not give', () => {
        expect(run({ held: 960 }).perHour).toBeCloseTo(5000, 6);
    });

    test('with a thin catalyst as well, buys at the pace the catalyst allows', () => {
        volumes[PRIME] = 960;
        const bound = run({ buys: [{ itemHrid: PRIME, unitsPerHour: 100, held: 0 }] });
        // A tenth of the pace: 1,000 less 10 copies at 50, less the 200 the coproduct would have sold for
        expect(bound.perHour).toBeCloseTo(300, 6);
        expect(bound.supply.pace).toBeCloseTo(0.1, 9);
        expect(bound.supply.label).toBe('buy-capped');
    });

    test('with the catalyst’s rest from the shop, runs at full pace', () => {
        volumes[PRIME] = 960;
        const bound = run({ buys: [{ itemHrid: PRIME, unitsPerHour: 100, held: 0, shopExtraPerHour: 2000 }] });
        // 10,000 less 100 copies at 50, the shop's 2,000 and the coproduct's 2,000
        expect(bound.perHour).toBeCloseTo(1000, 6);
        expect(bound.supply.pace).toBe(1);
    });
});

describe('a run that loses at any pace', () => {
    const losing = (extra) =>
        boundHeldHour({ full: 1000, premium: 150, copies: 100, held: 0, itemHrid: EYE, used: 100, ...extra });

    test('reads its full-speed loss, unlabeled, when its input slows it', () => {
        const bound = losing({ supplyOf: () => ({ pace: 0.5, rare: false, label: 'buy-capped', detail: 'slow' }) });
        expect(bound.perHour).toBe(-14_000);
        expect(bound.supply).toBeNull();
    });

    test('and when a thin catalyst would slow it', () => {
        state.game.itemDetailMap[PRIME] = { name: 'Prime Catalyst', isTradable: true };
        volumes = { [PRIME]: 960 };
        const bound = losing({ supplyOf: null, buys: [{ itemHrid: PRIME, unitsPerHour: 100, held: 0 }] });
        expect(bound.perHour).toBe(-14_000);
        expect(bound.supply).toBeNull();
    });
});

describe('an output retransmuted, in the Lookup and on the tooltip', () => {
    const PEARL = '/items/pearl';
    beforeEach(() => {
        state.game.itemDetailMap[PEARL] = { name: 'Pearl', isTradable: true };
        state.game.itemDetailMap[GEM].alchemyDetail = {
            bulkMultiplier: 1,
            transmuteSuccessRate: 1,
            transmuteDropTable: [{ itemHrid: PEARL, dropRate: 1, minCount: 1, maxCount: 1 }],
        };
        state.books[PEARL] = { ask: 900_000, bid: 800_000 };
        state.settings.alchemy_retransmute = true;
        state.settings.actionPanel_craftingPlanGoldPerHour = 1000;
    });
    const choicesOf = (gemMode) => {
        const { askOf, sellOf } = lookupMarketPricing();
        return computeUseIt(EYE, {
            askOf,
            sellOf,
            modeOf: (hrid) => (hrid === GEM ? gemMode : 'sell'),
            goldPerHour: 1000,
            getItemDetails: (hrid) => state.game.itemDetailMap[hrid],
            candidatesOf: itemCandidates,
            actions: ['transmute'],
            supplyOf: sourceSupply,
            heldOf: () => 0,
        }).actions[0].choices;
    };

    test('is held by what the retransmuting finally sells, so Auto no longer prefers it blind', () => {
        volumes = { [EYE]: BUSY, [GEM]: BUSY, [PEARL]: BUSY, [ESSENCE]: BUSY };
        const open = choicesOf('retransmute');
        expect(open.supply).toBeUndefined();
        expect(open.soldItems).toContain(PEARL);
        volumes[PEARL] = 240;
        const held = choicesOf('retransmute');
        expect(held.supply.label).toBe('vol-capped');
        expect(held.netPerHour).toBeLessThan(open.netPerHour);
        // Held, retransmuting earns less than selling the gem: Auto takes the sale
        const sold = choicesOf('sell').netPerHour;
        expect(held.netPerHour).toBeLessThan(sold);
        expect(choicesOf('auto').netPerHour).toBeCloseTo(sold, 4);
    });

    test('a thin catalyst holds the retransmuting attempts too, in the Lookup as on the tooltip', async () => {
        lookupSellThrottle();
        addCatalysts();
        volumes = { [EYE]: BUSY, [GEM]: BUSY, [PEARL]: BUSY, [ESSENCE]: BUSY, [PRIME]: BUSY, [CATALYST]: BUSY };
        const used = transmute().winningCatalystHrid;
        const open = choicesOf('retransmute');
        // Enough for the first attempts on the eye, not for those and the gems' as well
        const first = 3600 * 0.05;
        volumes[used] = Math.round((first * 24) / 0.25);
        const held = choicesOf('retransmute');
        const row = (await rowsOf(EYE)).find((text) => text.startsWith('• Retransmute:'));
        const ranked = rankAlchemyType('transmute').filter((entry) => entry.itemHrid === EYE);
        const [best] = await bestItems.withLiquidityCaps(ranked.map((entry) => bestItems.withRetransmute(entry)));
        expect(held.netPerHour).toBeLessThan(open.netPerHour);
        expect(row).toContain(`${formatKMB(held.netPerHour)}/hr`);
        expect(formatKMB(best.profitPerHour)).toBe(formatKMB(held.netPerHour));
    });

    test('reads the hour the tooltip’s Retransmute row reads', async () => {
        lookupSellThrottle();
        volumes = { [EYE]: BUSY, [GEM]: BUSY, [PEARL]: 4800, [ESSENCE]: BUSY };
        const row = (await rowsOf(EYE)).find((text) => text.startsWith('• Retransmute:'));
        const ranked = rankAlchemyType('transmute').filter((entry) => entry.itemHrid === EYE);
        const [best] = await bestItems.withLiquidityCaps(ranked.map((entry) => bestItems.withRetransmute(entry)));
        expect(row).toContain(`${formatKMB(choicesOf('retransmute').netPerHour)}/hr (vol-capped)`);
        expect(formatKMB(best.profitPerHour)).toBe(formatKMB(choicesOf('retransmute').netPerHour));
    });
});
