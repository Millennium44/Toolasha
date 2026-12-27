/** @vitest-environment happy-dom */

/**
 * The "from +" start level of the "Enhance any item" box, on the real solver, sweep and pricing rules; only the
 * market, the game data and the bench are stood in.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const ITEM = '/items/test_sword';
const MATERIAL = '/items/test_material';
const PROTECTION = '/items/mirror_of_protection';

/** `hrid::level` -> {ask, bid} */
const book = vi.hoisted(() => ({}));
const bench = vi.hoisted(() => ({ blessed: false, toolBonus: 0 }));
/** capProfitRate: each call waits here until the test answers it, unless `auto` is set */
const volume = vi.hoisted(() => ({ calls: [], auto: null }));

const gameData = vi.hoisted(() => ({
    itemDetailMap: {
        '/items/test_sword': {
            name: 'Test Sword',
            itemLevel: 10,
            enhancementCosts: [
                { itemHrid: '/items/test_material', count: 2 },
                { itemHrid: '/items/coin', count: 100 },
            ],
        },
        '/items/test_material': { name: 'Test Material' },
        '/items/coin': { name: 'Coin' },
        '/items/mirror_of_protection': { name: 'Mirror of Protection' },
    },
    actionDetailMap: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'enhancementXPH',
        getSettingValue: (key, fallback) => fallback,
        isFeatureEnabled: () => false,
        Z_FLOATING_PANEL: 1,
        COLOR_TOOLTIP_PROFIT: 'green',
        COLOR_TOOLTIP_LOSS: 'red',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => gameData,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getAchievementBuffFlatBoost: () => 0,
        characterData: null,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { on: () => {}, getPrice: (hrid, level = 0) => book[`${hrid}::${level}`] ?? null },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: () => 'ask',
    getItemPriceInfo: (hrid, { enhancementLevel = 0, mode } = {}) => {
        const quote = book[`${hrid}::${enhancementLevel}`];
        const price = quote?.[mode === 'bid' ? 'bid' : 'ask'] ?? null;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
    getItemPrice: (hrid) => book[`${hrid}::0`]?.ask ?? null,
    getItemPrices: (hrid, level = 0) => book[`${hrid}::${level}`] ?? null,
}));
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: () => null,
}));
vi.mock('../../utils/liquidity-cap.js', () => ({
    capProfitRate: (rate) =>
        new Promise((resolve) => {
            const uncapped = { goldPerHour: rate.goldPerHour, capped: false, limit: null };
            volume.calls.push({ rate, resolve });
            if (volume.auto) resolve({ ...uncapped, ...volume.auto });
        }),
    liquidityMarkerHtml: (limit) => `<span>${limit.note}</span>`,
}));
vi.mock('../../utils/game-lookups.js', () => ({ getShopCoinCost: () => 0 }));
vi.mock('../../utils/tea-parser.js', () => ({ parseArtisanBonus: () => 0, getDrinkConcentration: () => 0 }));
vi.mock('./enhancement-params-source.js', async (importOriginal) => ({
    ...(await importOriginal()),
    enhancementParamsFor: () => ({
        enhancingLevel: 10,
        houseLevel: 0,
        toolBonus: bench.toolBonus,
        speedBonus: 0,
        teas: { blessed: bench.blessed },
        guzzlingBonus: 1,
        blessedTeaBonus: 0.1,
    }),
    describeEnhancementSource: () => ({ kind: 'yours', label: 'Yours', detail: null }),
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    markPanelInteracted: () => {},
    clampPanelToViewport: () => {},
    saveGeometry: async () => {},
    clearSize: async () => {},
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: async () => {},
}));

const { default: panel } = await import('./xph-calculator.js');
const { calculateFromLevel, noFailureChance, readFromLevelInputs } = await import('./enhance-from-level.js');
const { calculateEnhancementPath, buildEnhancementTooltipHTML } = await import('./tooltip-enhancement.js');
const { enhancementParamsFor } = await import('./enhancement-params-source.js');
const { clearEnhancementMemo } = await import('../../utils/enhancement-calculator.js');

const $ = (id) => document.getElementById(id);
const out = () => $('mwi-xph-item-route-out');

function type(id, value) {
    $(id).value = value;
    $(id).dispatchEvent(new Event('input', { bubbles: true }));
}

function route(from, to, paid = '') {
    type('mwi-xph-item', 'test sword');
    type('mwi-xph-item-from', from);
    type('mwi-xph-item-target', to);
    type('mwi-xph-item-paid', paid);
    $('mwi-xph-item-route').click();
    return out().textContent;
}

function asHTML(html) {
    const div = document.createElement('div');
    div.innerHTML = html;
    return div.innerHTML;
}

const todaysRoute = (target) =>
    asHTML(
        buildEnhancementTooltipHTML(
            calculateEnhancementPath(ITEM, target, enhancementParamsFor('lab:route', ITEM), { priceContext: 'ask' })
        )
    );

beforeEach(() => {
    for (const key of Object.keys(book)) delete book[key];
    Object.assign(book, {
        [`${ITEM}::0`]: { ask: 1000, bid: 900 },
        [`${ITEM}::7`]: { ask: 500000, bid: 400000 },
        [`${ITEM}::10`]: { ask: 20000000, bid: 18000000 },
        [`${MATERIAL}::0`]: { ask: 1000, bid: 900 },
        [`${PROTECTION}::0`]: { ask: 100000, bid: 90000 },
    });
    bench.blessed = false;
    bench.toolBonus = 0;
    volume.calls = [];
    volume.auto = {};
    clearEnhancementMemo();
    document.body.innerHTML = '';
    panel.initialize();
});
afterEach(() => panel.disable());

describe('from +0', () => {
    test('renders exactly the +0 route, before and after using a start level', () => {
        route('0', '10');
        expect(out().innerHTML).toBe(todaysRoute(10));
        route('7', '10');
        expect(out().textContent).toContain('BOUGHT ITEM (+7 → +10)');
        route('0', '10', '12M');
        expect(out().innerHTML).toBe(todaysRoute(10));
    });

    test('a blank start level is +0', () => {
        route('', '10');
        expect(out().innerHTML).toBe(todaysRoute(10));
    });

    test('the paid box shows only above +0', () => {
        const wrap = $('mwi-xph-item-paid-wrap');
        expect(wrap.style.display).toBe('none');
        type('mwi-xph-item-from', '7');
        expect(wrap.style.display).toBe('inline-flex');
        type('mwi-xph-item-from', '0');
        expect(wrap.style.display).toBe('none');
    });
});

describe('from +7 to +10', () => {
    const config = () => enhancementParamsFor('lab:route', ITEM);

    test('buys at the ask and reports cost, plan, profit and both chances', async () => {
        route('7', '10');
        await settle();
        const text = out().textContent;
        const data = calculateFromLevel(ITEM, 7, 10, config());

        expect(data.startPrice).toBe(500000);
        expect(data.sale.afterTax).toBe(19200000);
        // 2 materials at 1000 and 100 coins an attempt, plus protections at the price of the cheapest item
        const protectionPrice = data.protectionItemHrid === ITEM ? 1000 : 100000;
        const byHand = 2100 * data.attempts + protectionPrice * data.protections;
        expect(data.enhancingCost).toBeCloseTo(byHand, 4);
        expect(data.totalCost).toBeCloseTo(500000 + byHand, 4);
        expect(data.profit).toBeCloseTo(19200000 - data.totalCost, 4);
        expect(data.profitPerHour).toBeCloseTo(data.profit / (data.time / 3600), 4);
        expect(text).toContain('+7 item: 500.00K (lowest ask)');
        expect(text).toContain('Cheapest expected cost: ');
        expect(text).toContain('+10 sale price: 20.00M (market, your Sell setting), 19.20M after tax');
        expect(text).toContain('Expected profit:');
        expect(text).toContain('Chance a run ends in profit: over 99.9%');
        expect(text).toContain('chance of reaching +10 with no failure');
        expect(out().querySelector('[data-toolasha-enh-item]')).toBeNull();
    });

    test('a typed price beats the ask', () => {
        const text = route('7', '10', '12.5M');
        expect(text).toContain('+7 item: 12.50M (your price)');
        expect(text).not.toContain('lowest ask');
    });

    test('an unreadable or zero paid price is refused, not replaced by the ask', () => {
        expect(route('7', '10', 'abc')).toContain('The paid price is not a price');
        expect(route('7', '10', '0')).toContain('The paid price is not a price');
    });

    test.each([
        ['nothing listed', null],
        ['only a bid', { ask: null, bid: 400000 }],
    ])('with %s at +7, asks for a price and shows no profit', (_, quote) => {
        delete book[`${ITEM}::7`];
        if (quote) book[`${ITEM}::7`] = quote;
        // Another level's price must not stand in
        book[`${ITEM}::6`] = { ask: 1234, bid: 1000 };
        const text = route('7', '10');
        expect(text).toContain('Nobody is selling a +7');
        expect(text).toContain('(without the +7 item)');
        expect(text).not.toContain('Total with item');
        expect(text).not.toContain('Expected profit');
        expect(text).not.toContain('ends in profit');
    });

    test('an unpriced target shows the cost and no profit', () => {
        delete book[`${ITEM}::10`];
        const text = route('7', '10');
        expect(text).toContain('A +10 has no price');
        expect(text).toContain('Total with item');
        expect(text).not.toContain('Expected profit');
        expect(text).not.toContain('ends in profit');
    });

    test('an unpriced protection leaves only the unprotected plan and no profit', () => {
        delete book[`${PROTECTION}::0`];
        delete book[`${ITEM}::0`];
        const text = route('7', '10');
        expect(text).toContain('Cheapest expected cost: no protection');
        expect(text).toContain('only the unprotected plan could be priced');
        expect(text).not.toContain('Expected profit');
        expect(text).not.toContain('ends in profit');
    });

    test('an unpriced material marks the cost as a floor and hides profit', () => {
        delete book[`${MATERIAL}::0`];
        const text = route('7', '10');
        expect(text).toContain('Total with item: at least');
        expect(text).toContain('Some inputs have no price; costs are understated.');
        expect(text).not.toContain('Expected profit');
        expect(text).not.toContain('ends in profit');
    });

    test('Blessed Tea changes the attempts and the no-failure chance', () => {
        const plain = calculateFromLevel(ITEM, 7, 10, config());
        bench.blessed = true;
        const blessed = calculateFromLevel(ITEM, 7, 10, config());
        expect(blessed.attempts).toBeLessThan(plain.attempts);
        expect(blessed.noFailureChance).toBeGreaterThan(plain.noFailureChance);
    });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const capped = (goldPerHour) => ({ goldPerHour, capped: true, limit: { note: 'limited by market volume' } });

describe('profit per hour and market volume', () => {
    test('caps the hourly figure only, for the target level', async () => {
        volume.auto = capped(1234);
        route('7', '10');
        await settle();
        expect(out().textContent).toContain('1.2K/hr · limited by market volume');
        expect(out().textContent).toContain('Expected profit: 16.5M per item');
        expect(volume.calls[0].rate.sells[0]).toMatchObject({ itemHrid: ITEM, enhancementLevel: 10 });
    });

    test('says when the volume is unknown', async () => {
        volume.auto = { unmeasured: [{ itemHrid: ITEM }] };
        route('7', '10');
        await settle();
        expect(out().textContent).toContain('/hr (volume unknown)');
    });

    test('an older answer does not land over a newer press, an edit or a closed panel', async () => {
        volume.auto = null;
        route('7', '10');
        route('7', '10', '12.5M');
        const [older, newer] = volume.calls;
        newer.resolve(capped(2000));
        await settle();
        older.resolve(capped(9000));
        await settle();
        expect(out().textContent).toContain('2.0K/hr');

        route('7', '10');
        type('mwi-xph-item-paid', '1M');
        volume.calls[2].resolve(capped(9000));
        await settle();
        expect(out().textContent).toBe('Press Route to update');

        route('7', '10');
        const box = out();
        panel.disable();
        volume.calls[3].resolve(capped(9000));
        await settle();
        expect(box.textContent).toContain('checking market volume');
    });
});

describe('the bought item and market volume', () => {
    test('a +from item taken at the ask holds the hour to how many of them trade', async () => {
        book[`${ITEM}::7`] = { ask: 1000, bid: 900 };
        book[`${ITEM}::10`] = { ask: 50_000_000, bid: 40_000_000 };
        const data = calculateFromLevel(ITEM, 7, 10, enhancementParamsFor());
        expect(data.profitPerHour).toBeGreaterThan(0);
        route(7, 10);
        await vi.waitFor(() => expect(volume.calls.length).toBe(1));
        expect(volume.calls[0].rate.buys).toEqual([
            { itemHrid: ITEM, enhancementLevel: 7, unitsPerHour: 3600 / data.time },
        ]);
    });

    test('a typed price is not held to what trades', async () => {
        book[`${ITEM}::10`] = { ask: 50_000_000, bid: 40_000_000 };
        route(7, 10, '1000');
        await vi.waitFor(() => expect(volume.calls.length).toBe(1));
        expect(volume.calls[0].rate.buys).toEqual([]);
    });
});

describe('a result and its inputs', () => {
    test.each([
        ['0', 'mwi-xph-item', 'test'],
        ['0', 'mwi-xph-item-target', '9'],
        ['0', 'mwi-xph-item-from', '7'],
        ['7', 'mwi-xph-item', 'test'],
        ['7', 'mwi-xph-item-from', '6'],
        ['7', 'mwi-xph-item-target', '9'],
        ['7', 'mwi-xph-item-paid', '1'],
    ])('from +%s, editing %s clears it without computing', (from, id, value) => {
        route(from, '10');
        const calls = volume.calls.length;
        type(id, value);
        expect(out().textContent).toBe('Press Route to update');
        expect(volume.calls.length).toBe(calls);
    });

    test.each(['mwi-xph-item', 'mwi-xph-item-from', 'mwi-xph-item-target', 'mwi-xph-item-paid'])(
        'Enter in %s runs Route',
        (id) => {
            type('mwi-xph-item', 'test sword');
            type('mwi-xph-item-from', '7');
            type('mwi-xph-item-target', '10');
            $(id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            expect(out().textContent).toContain('(+7 → +10)');
        }
    );
});

describe('what the route says and needs', () => {
    test('says mirrors are left out, in the panel colors', () => {
        expect(route('7', '10')).toContain("Philosopher's Mirror routes are not included.");
        expect(out().innerHTML).toContain('#00c896');
    });

    test('a missing +0 price does not touch a start above +0', () => {
        delete book[`${ITEM}::0`];
        const text = route('7', '10');
        expect(text).toContain('Expected profit');
        expect(text).not.toContain('at least');
    });
});

describe('invalid input', () => {
    test.each([
        ['10', '10', 'must be below the target (+10)'],
        ['12', '10', 'must be below the target (+10)'],
        ['25', '25', 'must be below the target (+20)'],
        ['-1', '10', 'whole number, 0 or more'],
        ['7.5', '10', 'whole number, 0 or more'],
        ['7', '', 'Enter a "to +" target level'],
    ])('from "%s" to "%s"', (from, to, message) => {
        expect(route(from, to)).toContain(message);
    });

    test('a target above the solver maximum is clamped', () => {
        expect(route('7', '25')).toContain('(+7 → +20)');
        expect(readFromLevelInputs({ from: '7', to: '25', paid: '' })).toEqual({ from: 7, to: 20, paid: null });
    });
});

describe('the odds, worked by hand', () => {
    test('no-failure chance with a 10% double jump', () => {
        // f2 = 0.5, f1 = 0.5 * (0.9 * 0.5 + 0.1) = 0.275, f0 = 0.5 * (0.9 * 0.275 + 0.1 * 0.5)
        expect(noFailureChance([0.5, 0.5, 0.5], 0, 3, 0.1)).toBeCloseTo(0.14875, 10);
        expect(noFailureChance([0.5, 0.5, 0.5], 0, 3, 0)).toBeCloseTo(0.125, 10);
    });

    test('+1 to +2: attempts, no-failure and break-even chance of profit', () => {
        // Rates 50% at +0, 45% at +1: t1 = 1 + 0.55 * (2 + t1) = 14/3 attempts, variance 242/9, fewest 1,
        // so the fitted gamma has shape (11/3)^2 / (242/9) = 0.5
        const first = calculateFromLevel(ITEM, 1, 2, enhancementParamsFor(), { paidPrice: 1000 });
        expect(first.attempts).toBeCloseTo(14 / 3, 8);
        expect(first.noFailureChance).toBeCloseTo(0.45, 8);

        book[`${ITEM}::2`] = { ask: 100000, bid: 90000 };
        const breakEven = 96000 - first.enhancingCost;
        const data = calculateFromLevel(ITEM, 1, 2, enhancementParamsFor(), { paidPrice: breakEven });
        expect(data.profit).toBeCloseTo(0, 6);
        // Sale equals expected cost: Phi(1 / (3 * sqrt(0.5))) = Phi(0.4714) = 0.681
        expect(data.profitChance).toBeCloseTo(0.6813, 3);
    });

    test('a run that cannot fail is certain either way', () => {
        bench.toolBonus = 1000;
        const data = calculateFromLevel(ITEM, 7, 10, enhancementParamsFor());
        expect(data.noFailureChance).toBe(1);
        expect(data.attempts).toBeCloseTo(3, 8);
        expect(data.profitChance).toBe(1);
        expect(calculateFromLevel(ITEM, 7, 10, enhancementParamsFor(), { paidPrice: 1e9 }).profitChance).toBe(0);
    });
});
