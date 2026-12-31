/** @vitest-environment happy-dom */
/**
 * What a badge shows for an item the market does not price, against the real net worth calculator: the
 * figure, and whether it is a floor, are net worth's own for that side of the book.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ initData: null, inventory: [], book: {}, settings: {}, artisan: 0 }));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key] ?? false,
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => {},
    getMarketValuesEpoch: () => 0,
    marketValueFor: () => null,
    believableValueFor: () => null,
    reconcileBook: (ask, bid) => ({ ask, bid }),
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPricesBatch: (items) =>
            new Map(
                items
                    .map(({ itemHrid, enhancementLevel = 0 }) => `${itemHrid}:${enhancementLevel}`)
                    .filter((key) => mocks.book[key])
                    .map((key) => [key, mocks.book[key]])
            ),
        getPrice: (hrid, level = 0) => mocks.book[`${hrid}:${level}`] ?? null,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getItemDetails: (hrid) => mocks.initData.itemDetailMap[hrid] ?? null,
        getInventory: () => mocks.inventory,
        getCurrentCharacterId: () => 'char-1',
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ calculateEnhancementPath: () => null }));
vi.mock('../enhancement/enhancement-params-source.js', () => ({ enhancementParamsFor: () => ({}) }));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('../networth/networth-cache-validation.js', () => ({ validateNetworthCache: () => {} }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { isInitialized: false } }));
vi.mock('../../utils/artisan-bonus.js', () => ({ getArtisanBonus: () => mocks.artisan }));
vi.mock('../../utils/background-work.js', () => ({ yieldToEventLoop: () => Promise.resolve() }));

const { default: manager } = await import('./inventory-badge-manager.js');
const { calculateItemValueDetailed } = await import('../networth/networth-calculator.js');

const INV = '/item_locations/inventory';
const gear = (name, type = 'main_hand') => ({
    name,
    isTradable: true,
    equipmentDetail: { type: `/equipment_types/${type}` },
});

function tile({ itemHrid, enhancementLevel, count }) {
    const el = document.createElement('div');
    el.innerHTML =
        `<svg><use href="/static/items_sprite.svg#${itemHrid.slice(7)}"></use></svg>` +
        `<div class="Item_count__x">${count}</div>` +
        (enhancementLevel ? `<div class="Item_enhancementLevel__x">+${enhancementLevel}</div>` : '');
    return el;
}

/**
 * Price one stack's tile, and the same stack in net worth with its pricing mode on each side.
 * @returns {Promise<{badge: Object, networth: Object}>} Unit prices per side and the partial marks
 */
async function both(itemHrid, enhancementLevel = 0, count = 3) {
    const item = { itemHrid, enhancementLevel, count, itemLocationHrid: INV };
    mocks.inventory = [item];
    const el = tile(item);
    await manager.calculateItemPrices([el]);
    const side = async (mode) => {
        mocks.settings.networth_pricingMode = mode;
        return calculateItemValueDetailed(item);
    };
    const [ask, bid] = [await side('ask'), await side('bid')];
    return {
        badge: {
            ask: Number(el.dataset.askValue),
            bid: Number(el.dataset.bidValue),
            partial: Boolean(el.dataset.partialValue),
        },
        networth: { ask: ask.value, bid: bid.value, partial: ask.partial || bid.partial },
        el,
    };
}

beforeEach(() => {
    mocks.artisan = 0;
    // The badge draws both sides at once, whatever the mode is set to
    mocks.settings = { networth_pricingMode: 'ask' };
    mocks.book = {
        '/items/a:0': { ask: 30, bid: 20 },
        '/items/b:0': { ask: 40, bid: 10 },
        '/items/base:0': { ask: 500, bid: 300 },
    };
    mocks.initData = {
        itemDetailMap: {
            '/items/a': { name: 'A', isTradable: true },
            '/items/b': { name: 'B', isTradable: true },
            '/items/base': gear('Base'),
            '/items/sword': gear('Sword'),
            '/items/tea': { name: 'Tea', isTradable: true },
        },
        actionDetailMap: {
            '/actions/sword': {
                type: '/action_types/cheesesmithing',
                inputItems: [
                    { itemHrid: '/items/a', count: 2 },
                    { itemHrid: '/items/b', count: 1 },
                ],
                upgradeItemHrid: '/items/base',
                outputItems: [{ itemHrid: '/items/sword', count: 1 }],
            },
            '/actions/tea': {
                type: '/action_types/brewing',
                inputItems: [{ itemHrid: '/items/a', count: 2 }],
                outputItems: [{ itemHrid: '/items/tea', count: 4 }],
            },
        },
        shopItemDetailMap: {},
    };
});

describe('unlisted gear, priced by its materials', () => {
    test("each side's materials are priced at that side, as net worth prices them", async () => {
        const { badge, networth } = await both('/items/sword');
        // Ask 2x30 + 40 + 500, bid 2x20 + 10 + 300, three of them
        expect(badge).toEqual({ ask: 1800, bid: 1050, partial: false });
        expect(badge).toEqual(networth);
    });

    test('the real Artisan bonus comes off the inputs only', async () => {
        mocks.artisan = 0.1;
        const { badge, networth } = await both('/items/sword');
        expect(badge.ask).toBeCloseTo(3 * (90 + 500), 6);
        expect(badge).toEqual(networth);
    });

    test('an input nothing prices leaves a floor, marked as net worth marks it', async () => {
        delete mocks.book['/items/b:0'];
        const { badge, networth } = await both('/items/sword');
        expect(badge).toEqual({ ask: 1680, bid: 1020, partial: true });
        expect(badge).toEqual(networth);
    });
});

describe('an item the market prices on one side, or not at all', () => {
    test('an empty side of a craftable piece takes its materials, the quoted side its order', async () => {
        mocks.book['/items/sword:0'] = { ask: null, bid: 700 };
        const { badge, networth } = await both('/items/sword');
        expect(badge).toEqual({ ask: 1800, bid: 2100, partial: false });
        expect(badge).toEqual(networth);
    });

    test('an item that is not gear is worth its materials too, per item made', async () => {
        const { badge, networth } = await both('/items/tea');
        expect(badge).toEqual({ ask: 45, bid: 30, partial: false });
        expect(badge).toEqual(networth);
    });

    test('a +N piece nothing prices at its level is carried at its +0 price, marked as a floor', async () => {
        mocks.book['/items/sword:0'] = { ask: 900, bid: 700 };
        const { badge, networth } = await both('/items/sword', 5, 1);
        expect(badge).toEqual({ ask: 900, bid: 700, partial: true });
        expect(badge).toEqual(networth);
    });

    test('a +14 piece whose cost cannot be built keeps its own order and fills only the empty side', async () => {
        Object.assign(mocks.settings, { networth_highEnhancementUseCost: true, networth_highEnhancementMinLevel: 13 });
        mocks.book['/items/sword:0'] = { ask: 900, bid: 700 };
        mocks.book['/items/sword:14'] = { ask: null, bid: 50_000 };
        const { badge, networth } = await both('/items/sword', 14, 1);
        expect(badge).toEqual({ ask: 900, bid: 50_000, partial: true });
        expect(badge).toEqual(networth);
    });

    test('an item nothing prices at all stays 0 and is named as not included', async () => {
        mocks.initData.itemDetailMap['/items/relic'] = { name: 'Relic', isTradable: true };
        const { badge, networth, el } = await both('/items/relic');
        expect(badge).toEqual({ ask: 0, bid: 0, partial: false });
        expect(badge).toEqual(networth);
        expect(el.dataset.expectPrice).toBe('Relic');
    });

    test('a currency left out of the totals on purpose is not priced by the fallback', async () => {
        mocks.initData.itemDetailMap['/items/guild_token'] = {
            name: 'Guild Token',
            categoryHrid: '/item_categories/currency',
        };
        mocks.initData.actionDetailMap['/actions/token'] = {
            inputItems: [{ itemHrid: '/items/a', count: 1 }],
            outputItems: [{ itemHrid: '/items/guild_token', count: 1 }],
        };
        const { badge, el } = await both('/items/guild_token');
        expect(badge).toEqual({ ask: 0, bid: 0, partial: false });
        expect(el.dataset.expectPrice).toBeUndefined();
    });
});
