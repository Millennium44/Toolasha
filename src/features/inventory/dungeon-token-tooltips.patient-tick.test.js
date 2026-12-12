/** @vitest-environment happy-dom */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

// The real token pricer and the real patient tick: the tooltip has to show what the inventory badge computes
const state = vi.hoisted(() => ({ handler: null, settings: {}, custom: {}, books: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        isFeatureEnabled: () => true,
        getSetting: (key) => state.settings[key] ?? true,
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        COLOR_TOOLTIP_INFO: '#abc',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            state.handler = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => [],
        getItemDetails: () => null,
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/sinister_token': { name: 'Sinister Token' },
                '/items/labyrinth_token': { name: 'Labyrinth Token' },
                '/items/task_token': { name: 'Task Token' },
                '/items/cowbell': { name: 'Cowbell' },
                '/items/cursed_ball': { name: 'Cursed Ball' },
                '/items/lodestone': { name: 'Lodestone' },
                '/items/task_crystal': { name: 'Task Crystal' },
            },
            shopItemDetailMap: {
                a: { itemHrid: '/items/cursed_ball', costs: [{ itemHrid: '/items/sinister_token', count: 3000 }] },
            },
            labyrinthShopItemDetailMap: {
                b: { itemHrid: '/items/lodestone', cost: { itemHrid: '/items/labyrinth_token', count: 100 } },
            },
            taskShopItemDetailMap: {
                c: { itemHrid: '/items/task_crystal', cost: { itemHrid: '/items/task_token', count: 10 } },
            },
        }),
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { liveSourced: false } }));
vi.mock('../../utils/market-data.js', () => {
    const getItemPrices = (hrid) => state.books[hrid] ?? null;
    const getItemPriceInfo = (hrid, { mode } = {}) => {
        if (state.custom[hrid]) return { price: state.custom[hrid], source: 'custom', estimated: false };
        const price = getItemPrices(hrid)?.[mode] ?? null;
        return { price, source: price ? 'book' : null, estimated: false };
    };
    return {
        onProfitPriceInputsChange: () => {},
        getItemPrices,
        getItemPriceInfo,
        getItemPrice: (hrid, options) => getItemPriceInfo(hrid, options).price,
        getModeBookSellPrice: () => null,
    };
});
vi.mock('../market/expected-value-calculator.js', () => ({ default: { calculateExpectedValue: () => null } }));
vi.mock('../../utils/dom.js', () => ({
    default: {
        fixTooltipOverflow: vi.fn(),
        createStyledDiv: (_style, text, className) => {
            const div = document.createElement('div');
            div.className = className;
            div.textContent = text;
            return div;
        },
    },
}));

const { default: tooltips } = await import('./dungeon-token-tooltips.js');
const { calculateDungeonTokenValue } = await import('../../utils/token-valuation.js');
const { nextPriceDown } = await import('../../utils/market-values.js');

const show = async (name) => {
    const el = document.createElement('div');
    el.className = 'MuiTooltip-popper';
    el.innerHTML =
        `<div class="ItemTooltipText_itemTooltipText__x"><div class="ItemTooltipText_name__x"><span>${name}</span></div>` +
        `<div>Amount: 6,000</div></div>`;
    document.body.appendChild(el);
    state.handler(el);
    await Promise.resolve();
    return el.querySelector('.dungeon-token-shop-injected');
};
const perToken = (block) => [...block.querySelectorAll('tr')][1].cells[3].textContent;

describe('token tooltips follow Sell: Patient -1', () => {
    beforeEach(() => {
        state.settings = { profitCalc_pricingMode: 'hybrid', dungeonTokenTooltips_crafts: false };
        state.custom = {};
        // Small prices, so one tick is visible after rounding
        state.books = {
            '/items/cursed_ball': { ask: 300_000, bid: 150_000 },
            '/items/lodestone': { ask: 10_000, bid: 5_000 },
            '/items/task_crystal': { ask: 1_000, bid: 500 },
            '/items/bag_of_10_cowbells': { ask: 5_000, bid: 2_500 },
        };
        document.body.innerHTML = '';
        tooltips.initialize();
    });
    afterEach(() => {
        tooltips.cleanup?.();
    });

    const tables = [
        ['Sinister Token', '/items/cursed_ball', 3000],
        ['Labyrinth Token', '/items/lodestone', 100],
        ['Task Token', '/items/task_crystal', 10],
    ];

    test.each(tables)('%s: the row drops one tick with the sell tick on', async (name, hrid, cost) => {
        const ask = state.books[hrid].ask;
        expect(perToken(await show(name))).toBe(String(ask / cost));
        state.settings.profitCalc_patientTickSell = true;
        const expected = Math.floor(nextPriceDown(ask, 0) / cost);
        expect(expected).toBeLessThan(ask / cost);
        expect(perToken(await show(name))).toBe(String(expected));
    });

    test('the buy tick alone changes nothing, and an instant sale reads the bid with no tick', async () => {
        state.settings.profitCalc_patientTickBuy = true;
        expect(perToken(await show('Sinister Token'))).toBe('100');
        state.settings.profitCalc_patientTickSell = true;
        state.settings.profitCalc_pricingMode = 'conservative';
        expect(perToken(await show('Sinister Token'))).toBe('50');
    });

    test('the row, the held total and the badge value agree, and the basis says one tick lower', async () => {
        state.settings.profitCalc_patientTickSell = true;
        const block = await show('Sinister Token');
        const badge = calculateDungeonTokenValue('/items/sinister_token');
        expect(perToken(block)).toBe(String(Math.floor(badge)));
        expect(block.querySelector('[title*="ask price (one tick lower) before tax"]')).not.toBeNull();
    });

    test('a custom price is used as typed, with no tick', async () => {
        state.settings.profitCalc_patientTickSell = true;
        state.custom['/items/cursed_ball'] = 600_000;
        expect(perToken(await show('Sinister Token'))).toBe('200');
    });

    test('the cowbell line drops one tick of the bag', async () => {
        state.settings.profitCalc_patientTickSell = true;
        const bag = nextPriceDown(5_000, 0);
        expect((await show('Cowbell')).textContent).toContain(`${Math.floor(bag / 10)} gold`);
    });
});
