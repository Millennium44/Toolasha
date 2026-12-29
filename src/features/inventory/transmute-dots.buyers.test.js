/** @vitest-environment happy-dom */
/**
 * The teal dot and the tooltip's alchemy lines need real buyers: a player who sells by listing is priced at the
 * asking price, so buy offers for a route's outputs must reach 70% of that. Real dot, hint and tooltip code on a
 * mocked game, market and calculator.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const world = vi.hoisted(() => ({
    mode: 'hybrid',
    gold: 1000,
    /** `${hrid}:${level}` */
    asks: {},
    bids: {},
    items: {},
    /** `type|hrid` -> calculator results */
    candidates: {},
    inventory: [],
    priceListeners: new Set(),
    anySetting: new Set(),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (id) => {
            if (id === 'inventory_transmuteDots') return true;
            if (id === 'actionPanel_craftingPlanGoldPerHour') return world.gold;
            return false;
        },
        getSettingValue: (id, fallback) => (id === 'profitCalc_pricingMode' ? world.mode : fallback),
        onAnySettingChange: (cb) => {
            world.anySetting.add(cb);
            return () => world.anySetting.delete(cb);
        },
        onSettingsLoaded: () => () => {},
        COLOR_TEXT_SECONDARY: '#888888',
        COLOR_TOOLTIP_PROFIT: '#047857',
        COLOR_TOOLTIP_INFO: '#2563eb',
        COLOR_TOOLTIP_LOSS: '#dc2626',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        currentCharacterId: 7,
        getCurrentCharacterId: () => 7,
        getInitClientData: () => ({ itemDetailMap: world.items }),
        getItemDetails: (hrid) => world.items[hrid] ?? null,
        getActionDrinkSlots: () => [],
        getInventory: () => world.inventory,
        getEquipment: () => new Map(),
        getSkills: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        lastFetchTimestamp: 1,
        getPrice: (hrid, level = 0) => ({
            ask: world.asks[`${hrid}:${level}`] ?? null,
            bid: world.bids[`${hrid}:${level}`] ?? null,
        }),
        on: (cb) => world.priceListeners.add(cb),
        off: (cb) => world.priceListeners.delete(cb),
    },
}));
vi.mock('./inventory-badge-manager.js', () => ({
    default: { registerProvider: () => {}, unregisterProvider: () => {} },
}));
vi.mock('../market/estimated-listing-age.js', () => ({ default: { cachedBookSide: () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: { calculateCandidateResults: (type, hrid) => world.candidates[`${type}|${hrid}`] ?? [] },
}));
vi.mock('../market/expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../market/profit-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/market-data.js', () => {
    const getPricingMode = (context, side) =>
        ({
            conservative: { buy: 'ask', sell: 'bid' },
            hybrid: { buy: 'ask', sell: 'ask' },
            optimistic: { buy: 'bid', sell: 'ask' },
            patientBuy: { buy: 'bid', sell: 'bid' },
        })[world.mode][side];
    return {
        getPricingMode,
        getItemPriceInfo: (hrid, { enhancementLevel = 0, side = 'sell' } = {}) => {
            const book = getPricingMode('profit', side) === 'ask' ? world.asks : world.bids;
            const price = book[`${hrid}:${enhancementLevel}`];
            return price > 0 ? { price, source: 'book' } : { price: null, source: null };
        },
        onProfitPriceInputsChange: () => {},
        withProfitPricingMode: (_mode, fn) => fn(),
    };
});

const dots = (await import('./transmute-dots.js')).default;
const { clearInsteadCache } = await import('../market/alchemy-instead-of-buying.js');
const { alchemyBeatsSelling } = await import('../market/transmute-beats-selling.js');
const tooltipPrices = (await import('../market/tooltip-prices.js')).default;

const TEAL = '#26d0aa';
const GRAY = '#888888';
const CHARM = '/items/brewing_charm';
const A = '/items/a';
const B = '/items/b';
const C = '/items/c';
const COIN = '/items/coin';

const price = (hrid, ask, bid, level = 0) => {
    if (ask === null) delete world.asks[`${hrid}:${level}`];
    else world.asks[`${hrid}:${level}`] = ask;
    if (bid === null) delete world.bids[`${hrid}:${level}`];
    else world.bids[`${hrid}:${level}`] = bid;
};
/** One calculator setup: 100 actions an hour, so a unit takes 36 s, 10 coins of time at the gold rate */
const setup = (type, itemHrid, dropRevenues = []) => ({
    actionType: type,
    itemHrid,
    actionsPerHour: 100,
    successRate: 1,
    requirementCosts: [{ itemHrid, count: 1, price: 0 }],
    catalystCostPerHour: 0,
    totalTeaCostPerHour: 0,
    dropRevenues,
});
/** An item that transmutes into `[hrid, dropRate]` pairs */
const item = (hrid, table, extra = {}) => {
    world.items[hrid] = {
        name: hrid.slice('/items/'.length),
        alchemyDetail: {
            transmuteSuccessRate: 1,
            transmuteDropTable: table.map(([drop, rate]) => ({
                itemHrid: drop,
                dropRate: rate,
                minCount: 1,
                maxCount: 1,
            })),
        },
        ...extra,
    };
    world.candidates[`transmute|${hrid}`] = [setup('transmute', hrid)];
};

const tile = (hrid, level = '') => {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__x';
    el.innerHTML =
        `<svg><use href="/sprite.svg#${hrid.slice('/items/'.length)}"></use></svg>` +
        (level ? `<div class="Item_enhancementLevel__y">${level}</div>` : '');
    return el;
};
const settle = () => vi.advanceTimersByTimeAsync(3000);
const start = async (...tiles) => {
    document.body.textContent = '';
    const inv = document.createElement('div');
    inv.className = 'Inventory_items__z';
    tiles.forEach((t) => inv.appendChild(t));
    document.body.appendChild(inv);
    dots.initialize();
    await settle();
};
const priceUpdate = async () => {
    world.priceListeners.forEach((cb) => cb());
    await settle();
};
const colors = (el) => [...el.querySelectorAll('.toolasha-transmute-dot')].map((dot) => dot.style.background);
const hover = async (hrid) => {
    const el = document.createElement('div');
    el.innerHTML = '<div class="ItemTooltipText_itemTooltipText__a"></div>';
    await tooltipPrices.injectInsteadOfSellingDisplay(el, hrid, hrid);
    return [...el.querySelectorAll('[title]')].map((row) => ({
        text: row.textContent,
        color: row.style.color,
        title: row.title,
    }));
};

beforeEach(() => {
    vi.useFakeTimers();
    clearInsteadCache();
    world.mode = 'hybrid';
    world.gold = 1000;
    world.asks = {};
    world.bids = {};
    world.items = { [A]: { name: 'a' }, [B]: { name: 'b' }, [C]: { name: 'c' } };
    world.candidates = {};
    world.inventory = [{ itemHrid: CHARM, count: 2, itemLocationHrid: '/item_locations/inventory' }];
    world.anySetting.clear();
    price(CHARM, 1000, 900);
});
afterEach(() => {
    dots.cleanup();
    vi.useRealTimers();
});

describe('a teal dot needs real buyers for the outputs', () => {
    /** Expert Brewing Charm's priced outputs as the book stood: [name, ask, best buy offer] */
    const charms = [
        ['cheese_charm', 265_000_000, null],
        ['craft_charm', 312_000_000, null],
        ['tailor_charm', 1_832_000_000, 151_200_000],
        ['alchemy_charm', 291_000_000, 241_000_000],
        ['enhance_charm', 392_000_000, 291_000_000],
    ];
    const brewing = () => {
        for (const [name, ask, bid] of charms) {
            world.items[`/items/${name}`] = { name };
            price(`/items/${name}`, ask, bid);
        }
        item(CHARM, [...charms.map(([name]) => [`/items/${name}`, 0.1]), [CHARM, 0.1]]);
        price(CHARM, 129_500_000, 113_600_000);
    };

    test('the charm case: no dot, no hint, one gray line with what buyers pay', async () => {
        brewing();
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([]);
        expect(alchemyBeatsSelling(CHARM)).toBeNull();
        const [line] = await hover(CHARM);
        expect(line.color).toBe(GRAY);
        // (151.2 + 241 + 291) x 0.1
        expect(line.text).toMatch(/^• Transmute: \+[\d.]+M\/unit listed, buyers pay 68\.3M$/);
        expect(line.text.length).toBeLessThanOrEqual(50);
        expect(line.title).toContain('at the asking price: buyers pay 68.32M.');
        expect(line.title).toContain('under 70% of their value');
    });

    test.each([
        ['75% covered', 3, 1, true],
        ['exactly 70%', 7, 3, true],
        ['just under 70%', 69, 31, false],
        ['half covered', 1, 1, false],
    ])('a sellable output beside an unsellable one, %s', async (_name, sellable, unsellable, lit) => {
        price(A, 100_000, 100_000);
        price(B, 100_000, null);
        const total = (sellable + unsellable) / 2;
        item(CHARM, [
            [A, sellable / total],
            [B, unsellable / total],
        ]);
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual(lit ? [TEAL] : []);
        expect((await hover(CHARM))[0].color === GRAY).toBe(!lit);
    });

    test('an offer for an output with no sell offer does not cover for a thin one', async () => {
        // A is all the figure rests on, and buyers pay 5% for it; B counts as nothing, so its offer counts as nothing
        price(A, 100_000, 5000);
        price(B, null, 80_000);
        item(CHARM, [
            [A, 0.5],
            [B, 0.5],
        ]);
        const charm = tile(CHARM);
        await start(charm);
        expect((await hover(CHARM))[0].color).toBe(GRAY);
        expect((await hover(CHARM))[0].text).toMatch(/buyers pay 2\.5K$/);
    });

    test.each([
        ['a decompose output', [A, B], []],
        ['a bonus drop', [A], [{ itemHrid: B, dropsPerHour: 100, isEssence: true }]],
    ])('nor does it for %s', async (_, outputs, bonus) => {
        price(A, 100_000, 5000);
        price(B, null, 80_000);
        item(CHARM, []);
        world.items[CHARM].alchemyDetail.decomposeItems = outputs.map((itemHrid) => ({ itemHrid, count: 1 }));
        world.candidates = { [`decompose|${CHARM}`]: [setup('decompose', CHARM, bonus)] };
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([]);
        const [line] = await hover(CHARM);
        expect(line.color).toBe(GRAY);
        expect(line.text).toMatch(/Decompose.*buyers pay 5\.0K$/);
    });

    test('two backed actions still leave the unbacked third its gray line', async () => {
        price(A, 100_000, null);
        price(B, 10_000, 9000);
        item(CHARM, [[A, 1]]);
        Object.assign(world.items[CHARM].alchemyDetail, {
            decomposeItems: [{ itemHrid: B, count: 1 }],
            isCoinifiable: true,
        });
        world.candidates[`decompose|${CHARM}`] = [setup('decompose', CHARM)];
        world.candidates[`coinify|${CHARM}`] = [setup('coinify', CHARM, [{ itemHrid: COIN, count: 5000 }])];
        const lines = await hover(CHARM);
        expect(lines.map((l) => l.text.split(':')[0])).toEqual(['• Decompose', '• Coinify', '• Transmute']);
        expect(lines.map((l) => l.color === GRAY)).toEqual([false, false, true]);
    });

    test('a returned copy of the input is no output', async () => {
        price(A, 100_000, null);
        item(CHARM, [
            [A, 0.1],
            [CHARM, 0.9],
        ]);
        price(CHARM, 1000, 1000);
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([]);
        expect((await hover(CHARM))[0].text).toMatch(/no buy offers$/);
    });

    test('no buy offers at all', async () => {
        price(A, 100_000, null);
        price(B, 100_000, null);
        item(CHARM, [
            [A, 1],
            [B, 1],
        ]);
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([]);
        const [line] = await hover(CHARM);
        expect(line.color).toBe(GRAY);
        expect(line.text).toMatch(/^• Transmute: \+[\d.]+K\/unit listed, no buy offers$/);
    });

    test('Coinify counts its coins in full, with no order book', async () => {
        world.items[CHARM] = { name: 'brewing_charm', alchemyDetail: { isCoinifiable: true } };
        world.candidates[`coinify|${CHARM}`] = [setup('coinify', CHARM, [{ itemHrid: COIN, count: 5000 }])];
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([TEAL]);
        expect((await hover(CHARM))[0].color).not.toBe(GRAY);
    });

    test('only the lower route is backed: the dot and the hint come from it, the richer one goes last', async () => {
        price(A, 100_000, null);
        price(B, 10_000, 9000);
        item(CHARM, [[A, 1]]);
        world.items[CHARM].alchemyDetail.decomposeItems = [{ itemHrid: B, count: 1 }];
        world.candidates[`decompose|${CHARM}`] = [setup('decompose', CHARM)];
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([TEAL]);
        expect(charm.querySelector('.toolasha-transmute-dot').title).toMatch(/^Decomposing beats selling/);
        expect(alchemyBeatsSelling(CHARM).actionType).toBe('decompose');
        const lines = await hover(CHARM);
        expect(lines.map((l) => l.text.split(':')[0])).toEqual(['• Decompose', '• Transmute']);
        expect(lines.map((l) => l.color === GRAY)).toEqual([false, true]);
    });

    test('a backed setup is not displaced by a richer one of the same action that is not', async () => {
        price(A, 10_000, 9000);
        price(B, 100_000, null);
        item(CHARM, [[A, 1]]);
        world.candidates[`transmute|${CHARM}`] = [
            setup('transmute', CHARM),
            setup('transmute', CHARM, [{ itemHrid: B, isRare: true, dropsPerHour: 100 }]),
        ];
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([TEAL]);
        expect((await hover(CHARM))[0].color).not.toBe(GRAY);
    });

    test.each([
        ['conservative', true],
        ['patientBuy', true],
        ['hybrid', false],
        ['optimistic', false],
    ])('%s pricing on a wide book: dot %s', async (mode, lit) => {
        world.mode = mode;
        price(A, 1_000_000, 5000);
        item(CHARM, [[A, 1]]);
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual(lit ? [TEAL] : []);
        const [line] = await hover(CHARM);
        expect(line.color === GRAY).toBe(!lit);
    });

    test('a buy offer that moves across the line moves the dot and the tooltip', async () => {
        price(A, 100_000, 69_000);
        item(CHARM, [[A, 1]]);
        const charm = tile(CHARM);
        await start(charm);
        expect(colors(charm)).toEqual([]);
        price(A, 100_000, 71_000);
        await priceUpdate();
        expect(colors(charm)).toEqual([TEAL]);
        expect((await hover(CHARM))[0].color).not.toBe(GRAY);
    });

    test('a +5 copy gets no teal dot and is not counted with the held +0 copies', async () => {
        price(A, 100_000, 90_000);
        item(CHARM, [[A, 1]]);
        world.inventory.push({
            itemHrid: CHARM,
            count: 4,
            enhancementLevel: 5,
            itemLocationHrid: '/item_locations/inventory',
        });
        const plain = tile(CHARM);
        const enhanced = tile(CHARM, '+5');
        await start(plain, enhanced);
        expect(colors(enhanced)).toEqual([]);
        expect(plain.querySelector('.toolasha-transmute-dot').title).toContain('Your 2: ');
    });
});
