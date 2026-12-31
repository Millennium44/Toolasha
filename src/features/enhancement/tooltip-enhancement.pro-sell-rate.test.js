/** @vitest-environment happy-dom */

/**
 * The Pro sell-rate line under the Pro path's Time: figures at both cost sides, and its absence off the
 * Pro path or without a real price at the item's level.
 */

import { describe, test, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import * as mathjs from 'mathjs';

const ITEM = '/items/test_sword';
const MATERIAL = '/items/test_material';
const MIRROR = '/items/philosophers_mirror';
const PROTECTION = '/items/mirror_of_protection';

const prices = {
    [ITEM]: { ask: 100, bid: 90 },
    [MATERIAL]: { ask: 5000, bid: 4800 },
    [MIRROR]: { ask: 2000, bid: 1900 },
    [PROTECTION]: { ask: 900000, bid: 850000 },
};

const settings = vi.hoisted(() => ({ store: {}, levelPrice: null, side: 'ask' }));

const gameData = {
    itemDetailMap: {
        [ITEM]: {
            name: 'Test Sword',
            itemLevel: 10,
            isTradable: true,
            enhancementCosts: [{ itemHrid: MATERIAL, count: 1 }],
        },
        [MATERIAL]: { name: 'Test Material', sellPrice: 100 },
        [MIRROR]: { name: "Philosopher's Mirror", sellPrice: 1 },
        [PROTECTION]: { name: 'Mirror of Protection', sellPrice: 1 },
    },
    actionDetailMap: {},
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => gameData,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getAchievementBuffFlatBoost: () => 0,
        characterData: null,
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        isFeatureEnabled: () => false,
        getSetting: (key) => settings.store[key] ?? false,
        getSettingValue: (key, fallback) => settings.store[key] ?? fallback,
        setSetting: (key, value) => {
            settings.store[key] = value;
        },
        COLOR_MIRROR: '#fff',
        COLOR_BORDER: '#fff',
        COLOR_TOOLTIP_INFO: '#fff',
        COLOR_TOOLTIP_PROFIT: '#fff',
        COLOR_TOOLTIP_LOSS: '#fff',
        COLOR_TOOLTIP_WARNING: '#ffb020',
        COLOR_XP_RATE: '#fff',
    },
}));

const PRO = {
    enhancingLevel: 148,
    houseLevel: 8,
    toolBonus: 25,
    speedBonus: 60,
    experienceBonus: 0,
    guzzlingBonus: 1,
    blessedTeaBonus: 0.01,
    teas: { blessed: true, ultraEnhancing: true },
    paramsSource: 'pro',
    manualOverrides: [],
};
const YOURS = { ...PRO, enhancingLevel: 1, teas: { blessed: false }, paramsSource: 'auto' };

vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => YOURS,
    getAutoDetectedParams: () => YOURS,
    getProRatesParams: () => PRO,
    describeParamsSource: () => null,
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { on: () => {}, getPrice: (hrid) => prices[hrid] || null },
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: (context, side) => (context === 'profit' && side === 'sell' ? settings.side : 'ask'),
    getItemPriceInfo: (hrid, { enhancementLevel = 0 } = {}) => {
        const quote = enhancementLevel > 0 ? null : prices[hrid];
        const price = quote?.ask > 0 ? quote.ask : null;
        return { price, source: price ? 'book' : null, estimated: false };
    },
    getItemPrice: (hrid) => prices[hrid]?.ask ?? 0,
    getItemPrices: (hrid, level) => (level === 0 ? (prices[hrid] ?? null) : hrid === ITEM ? settings.levelPrice : null),
}));

vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: () => null,
}));
vi.mock('../../utils/game-lookups.js', () => ({ getShopCoinCost: () => 0 }));

vi.mock('../../utils/tea-parser.js', () => ({
    parseArtisanBonus: () => 0,
    getDrinkConcentration: () => 0,
}));

const ironCow = vi.hoisted(() => ({ on: false }));
vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => ironCow.on,
}));

let calculateEnhancementPath;
let buildEnhancementTooltipHTML;
let proSellFigures;
let formatKMB3Digits;
let proBidLine;
let priceAtRate;

beforeAll(async () => {
    globalThis.math = mathjs;
    ({ calculateEnhancementPath, buildEnhancementTooltipHTML } = await import('./tooltip-enhancement.js'));
    ({ proSellFigures, proBidLine, priceAtRate } = await import('./pro-sell-rate.js'));
    ({ formatKMB3Digits } = await import('../../utils/formatters.js'));
});

const LEVEL = 3;

function open(params) {
    const data = calculateEnhancementPath(ITEM, LEVEL, params, { priceContext: 'ask' });
    document.body.innerHTML = `<div>${buildEnhancementTooltipHTML(data)}</div>`;
    return data;
}
const lineText = () => document.querySelector('.mwi-pro-sell-rate')?.textContent ?? null;

beforeEach(() => {
    settings.store = {};
    settings.side = 'ask';
    settings.levelPrice = { ask: 5_000_000, bid: 4_000_000, askEstimated: false, bidEstimated: false };
});

describe('Pro sell rate line', () => {
    test('shows the rate at both cost sides, from the section totals, time and floored tax', () => {
        const data = open(PRO);
        const { totalCost, totalTime } = data.optimalStrategy;
        const expected = proSellFigures({ cost: totalCost, seconds: totalTime, price: 5_000_000, taxRate: 0.04 });

        const text = lineText();
        expect(expected.net).toBe(4_800_000);
        expect(text).toContain('Pro selling at 5.00M (ask)');
        expect(text).toContain(`${formatKMB3Digits(Math.round(expected.perHour))}/hr at ask cost`);
        expect(text).toContain('/hr at bid cost');
        expect(text).toContain('4.80M each after tax');
    });

    test('follows the pricing mode side', () => {
        settings.side = 'bid';
        open(PRO);
        expect(lineText()).toContain('Pro selling at 4.00M (bid)');
    });

    test('a negative rate is shown with its sign', () => {
        settings.levelPrice = { ask: 1000, bid: 900, askEstimated: false, bidEstimated: false };
        open(PRO);
        expect(lineText()).toMatch(/-[\d.]+[KMB]?\/hr at ask cost/);
    });

    test('names a missing price instead of showing zero', () => {
        settings.levelPrice = null;
        open(PRO);
        expect(lineText()).toBe('Pro selling: no ask price for +3, so no rate');
        settings.levelPrice = { ask: 5_000_000, bid: 4_000_000, askEstimated: true, bidEstimated: false };
        open(PRO);
        expect(lineText()).toContain('no ask price');
    });

    test('says unpriced inputs when the path is partial', () => {
        prices[MATERIAL] = null;
        try {
            open(PRO);
            expect(lineText()).toContain('some inputs have no price, so no rate');
        } finally {
            prices[MATERIAL] = { ask: 5000, bid: 4800 };
        }
    });

    test('is absent on the player’s own path', () => {
        open(YOURS);
        expect(lineText()).toBeNull();
    });
});

describe('the pro hourly rate', () => {
    // Two routes to one item: the dearer one is so much faster that it is the cheaper one at a rate
    const FAST = { totalCost: 1_200_000, totalTime: 3600 };
    const SLOW = { totalCost: 1_000_000, totalTime: 36_000 };
    const bid = { bid: 1_300_000, cost: FAST.totalCost, seconds: FAST.totalTime };

    afterEach(() => {
        ironCow.on = false;
    });

    test.each([
        ['blank, own rate set', { own: '1m' }, {}, /under your 1\.00M\/hr. Break-even: 1,250,000$/],
        ['blank, no own rate', {}, {}, /^Pros earn 48\.0K\/hr at this price. Break-even: 1,250,000$/],
        [
            'set',
            { own: '10k', pro: '60k' },
            {},
            /under the 60\.0K\/hr pro rate. Break-even: 1,250,000 · at pro rate: 1,312,500$/,
        ],
        [
            'set, the faster route covers the rate at a lower bid',
            { pro: '60k' },
            { cheapestCost: SLOW.totalCost, routes: [SLOW, FAST] },
            /Break-even: 1,041,667 · at pro rate: 1,312,500$/,
        ],
        ['partial', { pro: '60k' }, { partial: true }, /some inputs have no price, so no cost to compare$/],
        ['Iron Cow pays no tax', { pro: '60k' }, { ironCow: true }, /Break-even: 1,200,000 · at pro rate: 1,260,000$/],
    ])('buy form line: %s', (_name, rates, extra, expected) => {
        ironCow.on = Boolean(extra.ironCow);
        settings.store = { itemTooltip_enhancingHourlyRate: rates.own, enhanceSim_proHourlyRate: rates.pro };
        expect(proBidLine({ ...bid, ...extra }).text).toMatch(expected);
    });

    test.each([
        ['blank keeps the own rate', PRO, { own: '1m' }, { own: true, pro: false }],
        ['blank with no rate shows neither', PRO, {}, { own: false, pro: false }],
        ['set replaces the own rate on the Pro path', PRO, { own: '1m', pro: '60m' }, { own: false, pro: true }],
        ['set, Iron Cow pays no tax', PRO, { pro: '60m', ironCow: true }, { own: false, pro: true }],
        ['set leaves your own path alone', YOURS, { own: '1m', pro: '60m' }, { own: true, pro: false }],
    ])('tooltip: %s', (_name, params, rates, shown) => {
        ironCow.on = Boolean(rates.ironCow);
        settings.store = { itemTooltip_enhancingHourlyRate: rates.own, enhanceSim_proHourlyRate: rates.pro };
        const data = open(params);
        const text = document.body.textContent;
        expect(text.includes('Your rate:')).toBe(shown.own);
        expect(text.includes('Pro would sell at:')).toBe(shown.pro);
        if (shown.pro) {
            const { totalCost, totalTime } = data.optimalStrategy;
            const price = priceAtRate(totalCost, totalTime, 60_000_000, rates.ironCow ? 0 : 0.04);
            expect(text).toContain(`${formatKMB3Digits(price)} (ask)`);
            expect(text).toMatch(/\(ask\) \/ [\d.]+[KMB]? \(bid\)/);
        }
    });

    test('tooltip: unpriced inputs give no price', () => {
        prices[MATERIAL] = null;
        try {
            settings.store = { enhanceSim_proHourlyRate: '60m' };
            open(PRO);
            expect(document.body.textContent).toContain('Pro would sell at: some inputs have no price, so no figure');
        } finally {
            prices[MATERIAL] = { ask: 5000, bid: 4800 };
        }
    });
});
