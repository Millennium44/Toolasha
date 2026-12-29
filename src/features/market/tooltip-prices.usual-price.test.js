/** @vitest-environment happy-dom */

/**
 * The note under a tooltip profit line that rests on an output priced well above usual: the real calculators, volume
 * measurement and history row shape, with only the game, the settings, the books and the history server as stand-ins.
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
    characterId: 1,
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
        getActionDetails: (hrid) => state.game.actionDetailMap[hrid] ?? null,
        getSkills: () => ['alchemy', 'cooking'].map((name) => ({ skillHrid: `/skills/${name}`, level: 100 })),
        getEquipment: () => new Map(),
        getInventory: () => state.inventory,
        getActionDrinkSlots: () => state.drinks ?? [],
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getMooPassBuffs: () => [],
        getCurrentCharacterGameMode: () => state.gameMode,
        getCurrentCharacterId: () => state.characterId,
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

vi.mock('../../utils/retransmute-value.js', async (importOriginal) => {
    const real = await importOriginal();
    return { ...real, retransmuteClockPlan: vi.fn(real.retransmuteClockPlan) };
});

const { default: tooltipPrices } = await import('./tooltip-prices.js');
const { default: calculator } = await import('./alchemy-profit-calculator.js');
const { default: containers } = await import('./expected-value-calculator.js');
const { default: marketLiquidity, resetLiquidityCache } = await import('../planner/market-liquidity.js');
const { liveSellRoutes, clearInsteadCache } = await import('./alchemy-instead-of-buying.js');
const { clearRetransmuteCaches, retransmuteClockPlan } = await import('../../utils/retransmute-value.js');
const { computeAllWindows } = await import('../../utils/market-volume-stats-math.js');
const { usualTradedPrice } = await import('./mooket/market-history-data.js');
const { craftUsualNote, USUAL_MAX_AGE_MS } = await import('./usual-price-note.js');
const { default: profitCalculator } = await import('./profit-calculator.js');
const { applyMarketValuesMessage, _resetMarketValues } = await import('../../utils/market-values.js');
const { isPriceEstimated } = await import('../../utils/market-data.js');
const { calculatePriceAfterTax } = await import('../../utils/profit-helpers.js');
const { formatKMB } = await import('../../utils/formatters.js');

const SWORD = '/items/cheese_sword';
const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const EYE = '/items/eye';
const GEM = '/items/gem';
const PEARL = '/items/pearl';
const ESSENCE = '/items/alchemy_essence';

/** What the history server answers by item: the price paid and the units traded an hour */
let history;
let source;

/** Hourly rows as mooket II sends them; an hour with no trade is a row with v 0 */
const hourly = ({ p, v = 100 }) => {
    const now = Math.floor(Date.now() / 1000);
    return Array.from({ length: 96 }, (_, i) => ({
        a: p + 1,
        b: p - 1,
        p,
        v: i % 8 === 7 ? 0 : v,
        market_value: p,
        time: now - i * 3600,
    }));
};

const action = (type) => ({
    hrid: `/actions/alchemy/${type}`,
    type: '/action_types/alchemy',
    baseTimeCost: 20_000_000_000,
    levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
});
const item = (name, extra = {}) => ({ name, isTradable: true, ...extra });
const transmutes = (table, rate = 0.5) =>
    item('Eye', {
        sellPrice: 10,
        alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: rate, transmuteDropTable: table },
    });
const drop = (itemHrid, dropRate = 1) => ({ itemHrid, dropRate, minCount: 1, maxCount: 1 });

beforeEach(() => {
    history = {
        [GEM]: { p: 50_000 },
        [CHEESE]: { p: 500 },
        [MILK]: { p: 400 },
        [EYE]: { p: 1000 },
        [ESSENCE]: { p: 300 },
    };
    source = { key: 'mooket2', hasVolume: true };
    resetLiquidityCache();
    window.Toolasha = {
        Market: {
            alchemyProfitCalculator: calculator,
            expectedValueCalculator: containers,
            marketHistoryAPI: {
                currentSource: () => source,
                fetchHistory: vi.fn(async (hrid) => (history[hrid] ? hourly(history[hrid]) : [])),
            },
        },
        Actions: { marketLiquidity },
    };
    state.characterId = 1;
    state.custom = {};
    state.gameMode = 'standard';
    state.marketData = null;
    state.inventory = [];
    state.settings = {
        itemTooltip_multiActionProfit: true,
        profitCalc_pricingMode: 'hybrid',
        profitCalc_liquidityCap: true,
        market_pooledHistory: true,
    };
    state.books = {
        [SWORD]: { ask: 1000, bid: 900 },
        [CHEESE]: { ask: 500, bid: 300 },
        [MILK]: { ask: 400, bid: 350 },
        [EYE]: { ask: 1000, bid: 900 },
        [GEM]: { ask: 90_000, bid: 45_000 },
        [ESSENCE]: { ask: 300, bid: 250 },
    };
    state.game = {
        actionDetailMap: Object.fromEntries(
            ['coinify', 'decompose', 'transmute'].map((type) => [`/actions/alchemy/${type}`, action(type)])
        ),
        openableLootDropMap: {},
        itemDetailMap: {
            [SWORD]: item('Cheese Sword', {
                sellPrice: 1000,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    decomposeItems: [
                        { itemHrid: CHEESE, count: 6 },
                        { itemHrid: MILK, count: 3 },
                    ],
                },
            }),
            [CHEESE]: item('Cheese'),
            [MILK]: item('Milk'),
            [EYE]: transmutes([drop(GEM)]),
            [GEM]: item("Orion's Gem"),
            [PEARL]: item('Pearl'),
            [ESSENCE]: item('Alchemy Essence'),
        },
    };
    // The crates alchemy finds, opened to coins: an unpriced one would leave every row a floor
    for (const size of ['small', 'medium', 'large']) {
        const crate = `/items/${size}_artisans_crate`;
        state.game.itemDetailMap[crate] = { name: `${size} crate`, isOpenable: true };
        state.game.openableLootDropMap[crate] = [drop('/items/coin')];
    }
    containers.containerCache.clear();
    clearRetransmuteCaches();
    clearInsteadCache();
});
afterEach(() => {
    delete window.Toolasha;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

const tooltip = () => {
    const el = document.createElement('div');
    el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
    el.dataset.pricesProcessedItem = 'hovered';
    document.body.appendChild(el);
    return el;
};
const measure = (...hrids) => Promise.all(hrids.map((hrid) => marketLiquidity.dailyVolume(hrid)));
const measureAll = () => measure(SWORD, CHEESE, MILK, EYE, GEM, PEARL, ESSENCE);
/** The same readings with no usual price, as the tooltip read them before there was a note */
const forgetUsual = async () => (await measureAll()).forEach((measured) => delete measured.usualPrice);
const notes = (el) => [...el.querySelectorAll('.mwi-usual-price-note')].map((node) => node.textContent);
const hover = async (hrid = EYE) => {
    const el = tooltip();
    await tooltipPrices.injectMultiActionProfitDisplay(el, hrid, 0);
    return el;
};
const without = (el) => {
    const copy = el.cloneNode(true);
    copy.querySelectorAll('.mwi-usual-price-note').forEach((node) => node.remove());
    return copy.innerHTML;
};
const perAction = (result) => result.profitPerHour / result.actionsPerHour;
const transmute = () => calculator.calculateAllProfits(EYE).transmute;
/** What the calculator says with these books set instead */
const at = (asks, compute) => {
    const before = state.books;
    state.books = { ...before };
    for (const [hrid, ask] of Object.entries(asks)) state.books[hrid] = { ...before[hrid], ask };
    try {
        return compute();
    } finally {
        state.books = before;
    }
};

describe('the usual price', () => {
    const now = 1_000_000_000_000;
    const row = (p, v, daysAgo = 0) => ({ p, v, time: now / 1000 - daysAgo * 86_400 });

    test('is the median by units of what was paid in the last three days', () => {
        expect(usualTradedPrice([row(10, 1), row(20, 9, 1 / 24), row(900, 1, 1), row(5000, 50, 4)], now)).toBe(20);
    });

    test('is the 3 day median the marketplace panel shows', () => {
        const rows = hourly({ p: 500 }).map((each, i) => ({ ...each, p: 500 + ((i * 37) % 101), v: (i * 13) % 17 }));
        const at = Date.now();
        const panel = computeAllWindows(rows, at).find((window) => window.days === 3).stats.medianPrice;
        expect(usualTradedPrice(rows, at)).toBe(panel);
    });

    /** The same price paid in three separate hours */
    const thrice = (p, units) => units.map((v, i) => row(p, v, i / 24));

    test('quiet and unpriced hours say nothing, and a handful of units or of hours is too little', () => {
        expect(usualTradedPrice([...thrice(10, [2, 1, 1]), row(-1, 9), row(30, 0)], now)).toBeNull();
        expect(usualTradedPrice(thrice(10, [3, 1, 1]), now)).toBe(10);
        expect(usualTradedPrice([row(10, 500), row(10, 500, 1 / 24)], now)).toBeNull();
        expect(usualTradedPrice(null, now)).toBeNull();
    });

    test('mooket I has no traded price, so none is kept for it', async () => {
        source = { key: 'mooket1', hasVolume: true, variant: '+vol' };
        const [measured] = await measure(GEM);
        expect(measured.known).toBe(true);
        expect(measured.usualPrice).toBeUndefined();
        expect(notes(await hover())).toEqual([]);
    });
});

describe('the note under an alchemy row', () => {
    test('says how far above usual, and what the calculator itself reads at that price', async () => {
        await measureAll();
        const usual = at({ [GEM]: 50_000 }, () => perAction(transmute()));
        const el = await hover();
        expect(notes(el)).toEqual([
            `Orion's Gem is priced 80% above usual. At usual prices: ${formatKMB(usual)}/action`,
        ]);
    });

    test('changes no figure, order or color', async () => {
        await measureAll();
        const noted = await hover();
        document.body.innerHTML = '';
        await forgetUsual();
        const plain = await hover();
        expect(notes(noted)).toHaveLength(1);
        expect(without(noted)).toBe(plain.innerHTML);
    });

    test('says a profit that turns into a loss', async () => {
        history[GEM] = { p: 1000 };
        await measureAll();
        const usual = at({ [GEM]: 1000 }, () => perAction(transmute()));
        expect(usual).toBeLessThan(0);
        expect(notes(await hover())[0]).toContain(`At usual prices: ${formatKMB(usual)}/action`);
    });

    test('two inflated outputs: the costlier one is named and the other counted', async () => {
        state.books[CHEESE] = { ask: 5000, bid: 300 };
        state.books[MILK] = { ask: 4000, bid: 350 };
        await measureAll();
        const decompose = () => calculator.calculateAllProfits(SWORD).decompose;
        const usual = at({ [CHEESE]: 500, [MILK]: 400 }, () => perAction(decompose()));
        expect(notes(await hover(SWORD))).toEqual([
            `Cheese is priced 900% above usual, +1 more. At usual prices: ${formatKMB(usual)}/action`,
        ]);
    });

    test('one output listed twice is one output', async () => {
        state.game.itemDetailMap[EYE] = transmutes([drop(GEM, 0.4), drop(GEM, 0.6)]);
        await measureAll();
        const usual = at({ [GEM]: 50_000 }, () => perAction(transmute()));
        expect(notes(await hover())).toEqual([
            `Orion's Gem is priced 80% above usual. At usual prices: ${formatKMB(usual)}/action`,
        ]);
    });

    test('the item itself coming back is no sale', async () => {
        state.game.itemDetailMap[EYE] = transmutes([drop(GEM, 0.5), drop(EYE, 0.5)]);
        history = { [EYE]: { p: 100 }, [GEM]: { p: 90_000 } };
        await measureAll();
        expect(notes(await hover())).toEqual([]);
    });

    test.each([
        ['under a quarter above usual', () => (history[GEM] = { p: 73_000 })],
        ['nothing traded', () => (history[GEM] = { p: 50_000, v: 0 })],
        ['no history for the item', () => delete history[GEM]],
        ['history off', () => (state.settings.market_pooledHistory = false)],
        ['the volume cap off', () => (state.settings.profitCalc_liquidityCap = false)],
        ['an Iron Cow', () => (state.gameMode = 'ironcow')],
        ['selling to buy offers', () => (state.settings.profitCalc_pricingMode = 'conservative')],
    ])('no note: %s', async (_name, arrange) => {
        arrange();
        await measureAll();
        expect(notes(await hover())).toEqual([]);
    });

    test('no note where the profit at usual prices is nearly the same', async () => {
        state.books[MILK] = { ask: 560, bid: 350 };
        await measureAll();
        expect(notes(await hover(SWORD))).toEqual([]);
    });

    test('no note with another output unpriced: the figure is only a floor', async () => {
        state.game.itemDetailMap[EYE] = transmutes([drop(GEM, 0.5), drop(PEARL, 0.5)]);
        await measureAll();
        const el = await hover();
        expect(el.textContent).toContain('unpriced output');
        expect(notes(el)).toEqual([]);
    });

    test('no note while another sold output has no reading: it may be inflated too', async () => {
        state.game.itemDetailMap[EYE] = transmutes([drop(GEM, 0.5), drop(PEARL, 0.5)]);
        state.books[PEARL] = { ask: 90_000, bid: 80_000 };
        await measureAll();
        expect(notes(await hover())).toEqual([]);
    });

    test('an output that was read and trades too little leaves the note to the others', async () => {
        state.game.itemDetailMap[EYE] = transmutes([drop(GEM, 0.5), drop(PEARL, 0.5)]);
        state.books[PEARL] = { ask: 90_000, bid: 80_000 };
        history[PEARL] = { p: 100, v: 0 };
        await measureAll();
        expect((await measure(PEARL))[0]).toMatchObject({ known: true, usualPrice: null });
        const usual = at({ [GEM]: 50_000 }, () => perAction(transmute()));
        expect(notes(await hover())).toEqual([
            `Orion's Gem is priced 80% above usual. At usual prices: ${formatKMB(usual)}/action`,
        ]);
    });

    test('an output priced from the value map is never called above usual', async () => {
        // An empty book: the game's value map is all there is
        state.books[ESSENCE] = { ask: null, bid: null };
        applyMarketValuesMessage({ marketValuesVersion: 1, marketItemValues: { [ESSENCE]: { 0: 3000 } } });
        history[ESSENCE] = { p: 100 };
        try {
            await measureAll();
            expect(isPriceEstimated(ESSENCE, { context: 'profit', side: 'sell' })).toBe(true);
            const [note] = notes(await hover());
            expect(note).toContain("Orion's Gem is priced 80% above usual.");
            expect(note).not.toContain('more');
        } finally {
            _resetMarketValues();
        }
    });

    test('a price set by hand is the player’s own', async () => {
        state.custom = { [GEM]: { sell: 90_000 } };
        await measureAll();
        expect(notes(await hover())).toEqual([]);
    });

    test('the Taurus Horn transmute', async () => {
        const rows = [
            ['sigil', 'Gemini Sigil', 0.173077, 19_920_000, 19_920_000],
            ['light', "Orion's Light", 0.173077, 14_300_000, 14_300_000],
            ['star', "Orion's Star", 0.173077, 30_600_000, 19_820_000],
            ['draco', "Draco's Eye", 0.115384, 33_600_000, 33_600_000],
            ['stone', "Crushed Philosopher's Stone", 0.25, 1_848_000, 1_848_000],
        ];
        const horn = '/items/taurus_horn';
        for (const [id, name, , ask, usual] of rows) {
            state.game.itemDetailMap[`/items/${id}`] = item(name);
            state.books[`/items/${id}`] = { ask, bid: ask * 0.9 };
            history[`/items/${id}`] = { p: usual };
        }
        state.books[horn] = { ask: 15_120_000, bid: 14_000_000 };
        state.game.itemDetailMap[horn] = {
            ...transmutes([...rows.map(([id, , rate]) => drop(`/items/${id}`, rate)), drop(horn, 0.115384)], 1),
            name: 'Taurus Horn',
        };
        await measure(...rows.map(([id]) => `/items/${id}`), horn, ESSENCE);
        const hornTransmute = () => calculator.calculateAllProfits(horn).transmute;
        const listed = perAction(hornTransmute());
        const usual = at({ '/items/star': 19_820_000 }, () => perAction(hornTransmute()));
        const fall = 0.173077 * 0.96 * (30_600_000 - 19_820_000);
        expect(Math.abs(listed - usual - fall)).toBeLessThan(5);
        expect(notes(await hover(horn))).toEqual([
            `Orion's Star is priced 54% above usual. At usual prices: ${formatKMB(listed - fall)}/action`,
        ]);
    });

    test('a usual price measured a day ago is no longer used', async () => {
        await measureAll();
        const later = Date.now() + USUAL_MAX_AGE_MS + 1000;
        vi.spyOn(Date, 'now').mockReturnValue(later);
        expect(notes(await hover())).toEqual([]);
    });

    test('appears once when the reading arrives, without moving or doubling a line', async () => {
        const el = await hover();
        expect(notes(el)).toEqual([]);
        await vi.waitFor(() => expect(notes(el)).toHaveLength(1));
        expect(el.querySelectorAll('.market-multi-action-injected')).toHaveLength(1);
        document.body.innerHTML = '';
        await forgetUsual();
        const plain = await hover();
        expect(without(el)).toBe(plain.innerHTML);
    });

    test('a tooltip on another item by then gets nothing', async () => {
        const el = await hover();
        el.dataset.pricesProcessedItem = 'another';
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(notes(el)).toEqual([]);
        expect(window.Toolasha.Market.marketHistoryAPI.fetchHistory).not.toHaveBeenCalled();
    });

    test('another character by then gets no note', async () => {
        const el = await hover();
        state.characterId = 2;
        await vi.waitFor(async () => expect((await measure(GEM))[0].known).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(notes(el)).toEqual([]);
    });
});

describe('the note under the Retransmute line', () => {
    beforeEach(() => {
        state.game.itemDetailMap[GEM].alchemyDetail = {
            bulkMultiplier: 1,
            transmuteSuccessRate: 1,
            transmuteDropTable: [drop(PEARL)],
        };
        state.books[PEARL] = { ask: 900_000, bid: 800_000 };
        history[PEARL] = { p: 300_000 };
        history[GEM] = { p: 90_000 };
        state.settings.alchemy_retransmute = true;
        state.settings.actionPanel_craftingPlanGoldPerHour = 1000;
    });

    test('reads what the plan reads with the books at the usual price', async () => {
        await measureAll();
        const usual = at({ [PEARL]: 300_000 }, () => retransmuteClockPlan(transmute(), {}).clockPerAction);
        clearRetransmuteCaches();
        const listed = retransmuteClockPlan(transmute(), {}).clockPerAction;
        const el = await hover();
        expect(notes(el)).toEqual([`Pearl is priced 200% above usual. At usual prices: ${formatKMB(usual)}/action`]);
        expect(el.textContent).toContain(`(${formatKMB(listed)}/action)`);
        // The note's own solve leaves the shared cache as it was
        expect(retransmuteClockPlan(transmute(), {}).clockPerAction).toBeCloseTo(listed, 6);
    });

    test('holds a book it retransmutes to its usual price too', async () => {
        // Held at their usual prices, retransmuting the gem still beats selling it; held at the pearl's alone, the
        // gem's inflated price would take it
        history[GEM] = { p: 40_000 };
        history[PEARL] = { p: 60_000 };
        await measureAll();
        const usual = at({ [GEM]: 40_000, [PEARL]: 60_000 }, () => {
            clearRetransmuteCaches();
            const plan = retransmuteClockPlan(transmute(), {});
            expect(plan.differs).toBe(true);
            return plan.differs ? plan.clockPerAction : perAction(transmute());
        });
        clearRetransmuteCaches();
        expect(notes(await hover()).at(-1)).toContain(`At usual prices: ${formatKMB(usual)}/action`);
    });

    test('never holds the hovered item’s own price, which a deeper book can drop', async () => {
        state.game.itemDetailMap[EYE] = transmutes([drop(GEM)], 0.01);
        state.game.itemDetailMap[GEM].alchemyDetail.transmuteDropTable = [
            drop(PEARL),
            { itemHrid: EYE, dropRate: 1, minCount: 50, maxCount: 50 },
        ];
        state.books[GEM] = { ask: 200_000, bid: 45_000 };
        history = { [EYE]: { p: 100 }, [GEM]: { p: 40_000 }, [PEARL]: { p: 20_000 }, [ESSENCE]: { p: 300 } };
        await measureAll();
        const usual = at({ [GEM]: 40_000, [PEARL]: 20_000 }, () => {
            clearRetransmuteCaches();
            const plan = retransmuteClockPlan(transmute(), {});
            return plan.differs ? plan.clockPerAction : perAction(transmute());
        });
        clearRetransmuteCaches();
        expect(notes(await hover()).at(-1)).toContain(`At usual prices: ${formatKMB(usual)}/action`);
    });

    /** The note right under the Retransmute line, or null */
    const under = async () => {
        const rows = [...(await hover()).querySelectorAll('div')];
        const next = rows.find((div) => div.textContent.startsWith('• Retransmute')).nextElementSibling;
        return next?.classList.contains('mwi-usual-price-note') ? next.textContent : null;
    };

    test('no note where a book with no reading is sold once prices are usual', async () => {
        // The pearl is not worth making at its usual price, so the gem is sold, at a price nobody checked
        delete history[GEM];
        history[PEARL] = { p: 1000 };
        await measureAll();
        expect(await under()).toBe(null);
    });

    test('a book with no reading that is retransmuted either way holds nothing back', async () => {
        delete history[GEM];
        await measureAll();
        const usual = at({ [PEARL]: 300_000 }, () => retransmuteClockPlan(transmute(), {}).clockPerAction);
        clearRetransmuteCaches();
        expect(await under()).toContain(`At usual prices: ${formatKMB(usual)}/action`);
    });

    test('a book with no reading that the plan never reaches holds nothing back', async () => {
        // The pearl is sold, and what it could be turned into is another chain
        state.game.itemDetailMap[PEARL] = { ...transmutes([drop(MILK)], 0.01), name: 'Pearl' };
        state.game.itemDetailMap[MILK] = { ...transmutes([drop(CHEESE)], 1), name: 'Milk' };
        state.books[CHEESE] = { ask: 20_000_000, bid: 800_000 };
        delete history[MILK];
        await measureAll();
        const reached = retransmuteClockPlan(transmute(), {}).policy.map((node) => `${node.itemHrid}:${node.action}`);
        expect(reached).toContain(`${MILK}:retransmute`);
        expect(reached).toContain(`${PEARL}:sell`);
        clearRetransmuteCaches();
        expect(await under()).toContain('At usual prices:');
    });

    test('no note where the plan at usual prices sells a book with no reading', async () => {
        // The gem is sold at its listed price; at its usual one it is retransmuted into the pearl, which nobody measured
        state.game.itemDetailMap[EYE] = transmutes([drop(GEM, 0.5), drop(MILK, 0.5)]);
        state.game.itemDetailMap[MILK] = { ...transmutes([drop(CHEESE)], 1), name: 'Milk' };
        state.books[GEM] = { ask: 20_000_000, bid: 45_000 };
        state.books[CHEESE] = { ask: 20_000_000, bid: 800_000 };
        state.books[PEARL] = { ask: 8_000_000, bid: 50_000 };
        history = {
            [EYE]: { p: 1000 },
            [ESSENCE]: { p: 300 },
            [GEM]: { p: 1000 },
            [MILK]: { p: 400 },
            [CHEESE]: { p: 20_000_000 },
        };
        await measureAll();
        const gemIn = (plan) => plan.policy.find((node) => node.itemHrid === GEM).action;
        expect(gemIn(retransmuteClockPlan(transmute(), {}))).toBe('sell');
        clearRetransmuteCaches();
        expect(at({ [GEM]: 1000 }, () => gemIn(retransmuteClockPlan(transmute(), {})))).toBe('retransmute');
        clearRetransmuteCaches();
        const line = async () => {
            const el = await hover();
            const rows = [...el.querySelectorAll('div')];
            const found = rows.find((div) => div.textContent.startsWith('• Retransmute'));
            return found.nextElementSibling?.classList.contains('mwi-usual-price-note') ?? false;
        };
        expect(await line()).toBe(false);
        // With the pearl read there is one to show, so it was the missing reading that held it back
        history[PEARL] = { p: 8_000_000 };
        await measure(PEARL);
        expect(await line()).toBe(true);
    });

    test('solves once for one tooltip, however often it is redrawn', async () => {
        const catalyst = '/items/catalyst_of_transmutation';
        state.game.itemDetailMap[catalyst] = item('Catalyst of Transmutation');
        history[catalyst] = { p: 100 };
        await measureAll();
        retransmuteClockPlan.mockClear();
        const noteSolves = () => retransmuteClockPlan.mock.calls.filter((call) => call[2]?.sellCaps).length;
        const el = await hover();
        const first = el.querySelector('.market-multi-action-injected').firstElementChild;
        expect(noteSolves()).toBe(1);
        await vi.waitFor(() => expect(first.isConnected).toBe(false));
        expect(notes(el)).toHaveLength(1);
        expect(noteSolves()).toBe(1);
    });

    test('drops the retransmuting where it is not worth it at the usual price', async () => {
        history[PEARL] = { p: 1000 };
        await measureAll();
        const usual = at({ [PEARL]: 1000 }, () => {
            const plan = retransmuteClockPlan(transmute(), {});
            expect(plan.differs).toBe(false);
            return perAction(transmute());
        });
        clearRetransmuteCaches();
        expect(notes(await hover())[0]).toContain(`At usual prices: ${formatKMB(usual)}/action`);
    });
});

describe('the note on the "Instead of selling" transmute line', () => {
    const line = async () => {
        const el = tooltip();
        await tooltipPrices.injectInsteadOfSellingDisplay(el, EYE, 'Eye');
        return el;
    };
    const margin = () => liveSellRoutes(EYE).routes.find((route) => route.actionType === 'transmute').margin;

    test('reads the gain per unit the route would have at the usual price, inside its own line', async () => {
        await measureAll();
        const usual = at({ [GEM]: 50_000 }, () => {
            clearInsteadCache();
            return margin();
        });
        clearInsteadCache();
        const el = await line();
        expect(notes(el)).toEqual([`Orion's Gem is priced 80% above usual. At usual prices: ${formatKMB(usual)}/unit`]);
        expect(el.querySelector('[data-selling-action="transmute"] .mwi-usual-price-note')).not.toBeNull();
    });

    const insteadOn = async (hrid) => {
        const el = tooltip();
        await tooltipPrices.injectInsteadOfSellingDisplay(el, hrid, hrid);
        return el;
    };
    const gain = (hrid, type) => {
        clearInsteadCache();
        return liveSellRoutes(hrid).routes.find((route) => route.actionType === type).margin;
    };

    test.each([1, 10])('has it on the decompose line, %i to an action', async (bulk) => {
        state.game.itemDetailMap[SWORD].alchemyDetail.bulkMultiplier = bulk;
        await measureAll();
        const usual = at({ [CHEESE]: 500, [MILK]: 400 }, () => gain(SWORD, 'decompose'));
        const listed = { ...state.books };
        state.books[CHEESE] = { ask: 5000, bid: 300 };
        state.books[MILK] = { ask: 4000, bid: 350 };
        clearInsteadCache();
        const el = await insteadOn(SWORD);
        state.books = listed;
        expect(el.querySelector('[data-selling-action="decompose"] .mwi-usual-price-note').textContent).toContain(
            `At usual prices: ${formatKMB(usual)}/unit`
        );
    });

    test('has it on the coinify line', async () => {
        state.game.itemDetailMap[SWORD].alchemyDetail = { bulkMultiplier: 1, isCoinifiable: true };
        state.books[ESSENCE] = { ask: 1_000_000, bid: 250 };
        await measureAll();
        const usual = at({ [ESSENCE]: 300 }, () => gain(SWORD, 'coinify'));
        clearInsteadCache();
        const el = await insteadOn(SWORD);
        expect(el.querySelector('[data-selling-action="coinify"] .mwi-usual-price-note').textContent).toContain(
            `At usual prices: ${formatKMB(usual)}/unit`
        );
    });

    test('arrives with the reading, once', async () => {
        const el = await line();
        expect(notes(el)).toEqual([]);
        await vi.waitFor(() => expect(notes(el)).toHaveLength(1));
        expect(el.querySelectorAll('[data-selling-action="transmute"]')).toHaveLength(1);
    });
});

describe('the craft note against the real calculator', () => {
    const TEA = '/items/gourmet_tea';
    beforeEach(() => {
        state.game.itemDetailMap[TEA] = item('Gourmet Tea', {
            consumableDetail: {
                usableInActionTypeMap: { '/action_types/cooking': true },
                buffs: [{ typeHrid: '/buff_types/gourmet', flatBoost: 0.12 }],
            },
        });
        state.game.actionDetailMap['/actions/cooking/gem'] = {
            hrid: '/actions/cooking/gem',
            type: '/action_types/cooking',
            baseTimeCost: 20_000_000_000,
            levelRequirement: { skillHrid: '/skills/cooking', level: 40 },
            inputItems: [{ itemHrid: CHEESE, count: 3 }],
            outputItems: [{ itemHrid: GEM, count: 2 }],
            essenceDropTable: [{ itemHrid: ESSENCE, dropRate: 0.5, minCount: 1, maxCount: 3 }],
        };
        state.drinks = [{ itemHrid: TEA }];
        state.inventory = [{ itemHrid: TEA, count: 100, itemLocationHrid: '/item_locations/inventory' }];
        state.books[TEA] = { ask: 500, bid: 450 };
        history[ESSENCE] = { p: 100 };
    });
    afterEach(() => (state.drinks = undefined));

    test('asks for the readings itself, and arrives with them', async () => {
        const listed = await profitCalculator.calculateProfit(GEM);
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, listed);
        expect(notes(el)).toEqual([]);
        await vi.waitFor(() => expect(notes(el)).toHaveLength(1));
        expect(notes(el)[0]).toContain('+1 more');
    });

    test('reads what the calculator reads with the outputs at their usual price', async () => {
        await measureAll();
        const listed = await profitCalculator.calculateProfit(GEM);
        expect(listed.efficiencyMultiplier).toBeGreaterThan(1);
        expect(listed.gourmetBonusItems).toBeGreaterThan(0);
        expect(listed.bonusRevenue.bonusDrops.length).toBeGreaterThan(0);
        expect(listed.hasMissingPrices).toBe(false);
        const before = state.books;
        state.books = { ...before, [GEM]: { ask: 50_000, bid: 45_000 }, [ESSENCE]: { ask: 100, bid: 90 } };
        const usual = await profitCalculator.calculateProfit(GEM);
        state.books = before;

        // These outputs trade too slowly for the hour they are made at: the line is held, and so is the note
        const held = tooltipPrices._boundCraftHour(usual).profitPerHour;
        expect(held).toBeLessThan(usual.profitPerHour);
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, listed);
        expect(notes(el)).toEqual([
            `Orion's Gem is priced 80% above usual, +1 more. At usual prices: ${formatKMB(held)}/hr`,
        ]);
    });
});

describe('the note under the craft profit', () => {
    const craft = {
        itemHrid: GEM,
        itemName: "Orion's Gem",
        actionsPerHour: 100,
        efficiencyMultiplier: 1.5,
        itemsPerHour: 150,
        gourmetBonusItems: 15,
        outputPrice: 90_000,
        profitPerHour: 5_000_000,
        profitPerDay: 120_000_000,
        itemPrice: { bid: 45_000, ask: 90_000 },
        bonusRevenue: { bonusDrops: [] },
    };
    // 165 items an hour at 50,000 in place of 90,000, each after its own tax
    const usualHour = 5_000_000 - 165 * (calculatePriceAfterTax(90_000) - calculatePriceAfterTax(50_000));

    test('takes the sale tax once, per hour, and leaves the figure alone', async () => {
        await measureAll();
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, craft);
        expect(notes(el)).toEqual([
            `Orion's Gem is priced 80% above usual. At usual prices: ${formatKMB(usualHour)}/hr`,
        ]);
        const noted = without(el);
        document.body.innerHTML = '';
        await forgetUsual();
        const plain = tooltip();
        tooltipPrices.injectProfitDisplay(plain, craft);
        expect(noted).toContain('Net: ');
        expect(noted).toBe(plain.innerHTML);
    });

    test('is held to what the output sells, as the line above it is', async () => {
        history[GEM] = { p: 50_000, v: 2 };
        await measureAll();
        const rich = { ...craft, profitPerHour: 20_000_000 };
        const usual = 20_000_000 - (5_000_000 - usualHour);
        const held = tooltipPrices._boundCraftHour({ ...rich, profitPerHour: usual }).profitPerHour;
        expect(held).toBeLessThan(usual);
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, rich);
        expect(notes(el)[0]).toContain(`At usual prices: ${formatKMB(held)}/hr`);
    });

    test('arrives with the reading, in the same place, once', async () => {
        const el = tooltip();
        tooltipPrices.injectProfitDisplay(el, craft);
        const marker = document.createElement('div');
        el.firstChild.appendChild(marker);
        await vi.waitFor(() => expect(notes(el)).toHaveLength(1));
        expect(el.querySelectorAll('.market-profit-injected')).toHaveLength(1);
        expect(el.firstChild.lastChild).toBe(marker);
    });

    test.each([
        ['selling for your own use', { excludeSellTax: true }],
        ['a part unpriced', { hasMissingPrices: true }],
        ['an estimated output price', { outputPriceMissing: true, outputPriceEstimated: true }],
        ['an enhanced output', { outputVariants: [{ enhancementLevel: 3 }] }],
        ['a loss already', { profitPerHour: -1 }],
    ])('no note: %s', async (_name, change) => {
        await measureAll();
        const hour = (data) => tooltipPrices._boundCraftHour(data);
        expect(craftUsualNote(craft, hour)).not.toBe('');
        expect(craftUsualNote({ ...craft, ...change }, hour)).toBe('');
    });
});
