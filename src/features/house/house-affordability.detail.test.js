/** @vitest-environment happy-dom */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    combined: {},
    prices: {},
    items: {},
    details: {
        '/house_rooms/dojo': {
            name: 'Dojo',
            upgradeCostsMap: {
                1: [
                    { itemHrid: '/items/coin', count: 5000 },
                    { itemHrid: '/items/birch_lumber', count: 300 },
                    { itemHrid: '/items/mystery_goo', count: 7 },
                ],
            },
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { Z_FLOATING_PANEL: 1000, getSettingValue: (_key, fallback) => fallback, onSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ houseRoomDetailMap: game.details, itemDetailMap: game.items }),
        getCombinedData: () => game.combined,
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }),
        on: () => {},
        off: () => {},
    },
}));
// The real price chain the headline cost uses; only the cumulative build cost is stubbed
vi.mock('../../utils/house-cost-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateHouseBuildCost: (hrid, level) => (game.buildCost?.[hrid] ?? 1000) * level,
}));
vi.mock('../../utils/overlay-rows.js', () => ({ registerRow: () => {} }));
vi.mock('../../utils/formatters.js', () => ({ formatLargeNumber: (n) => String(n) }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // A number is the quote on every side; an object quotes only the modes it names
    getItemPrice: (hrid, options = {}) => {
        const quote = game.prices[hrid];
        if (quote && typeof quote === 'object') return quote[options.mode ?? 'buy'] ?? null;
        return quote ?? 0;
    },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {} }));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (_k, _s, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_k, _s, fallback) => fallback,
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));

const { housesPanel } = await import('./house-affordability.js');

/** Draw the real panel render against a given inventory and read what the detail pane says */
function detailText(items) {
    game.combined = { characterHouseRoomMap: {}, characterItems: items };
    housesPanel.gridEl = document.createElement('div');
    housesPanel.detailEl = document.createElement('div');
    housesPanel.titleEl = document.createElement('span');
    housesPanel.selected = '/house_rooms/dojo';
    housesPanel._render();
    return housesPanel.detailEl.textContent;
}

beforeEach(() => {
    game.prices = { '/items/birch_lumber': 2 };
    game.items = {};
});
afterEach(() => {
    housesPanel.gridEl = housesPanel.detailEl = housesPanel.titleEl = null;
    housesPanel.selected = null;
});

describe('the Houses panel says what is still missing', () => {
    test('short on coins alone is not "every material is already in hand"', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 1200 },
            { itemHrid: '/items/birch_lumber', count: 300 },
            { itemHrid: '/items/mystery_goo', count: 7 },
        ]);
        expect(text).not.toContain('Every material is already in hand');
        expect(text).toContain('Short 3800 coins');
    });

    test('a missing material with no quote is named as unpriced, not counted as free', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: 300 },
        ]);
        expect(text).not.toContain('Every material is already in hand');
        expect(text).toContain('1 missing material has no price');
    });

    test('a priced shortfall is still totalled, with the unpriced one flagged beside it', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: 100 },
        ]);
        expect(text).toContain('Missing materials cost about 400 (+1 unpriced)');
    });

    test('a missing material priced only on the bid, or only by the vendor, is costed like the headline', () => {
        // The headline upgrade cost falls back buy side -> ask -> bid -> vendor sell price; the shortfall read ask only
        game.prices = { '/items/birch_lumber': { bid: 3 } };
        game.items = { '/items/mystery_goo': { sellPrice: 5 } };
        const text = detailText([{ itemHrid: '/items/coin', count: 9000 }]);
        // 300 lumber at the bid 3 + 7 goo at the vendor's 5
        expect(text).toContain('Missing materials cost about 935');
        expect(text).not.toContain('unpriced');
    });

    test('everything held says so', () => {
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: 300 },
            { itemHrid: '/items/mystery_goo', count: 7 },
        ]);
        expect(text).toContain('Every material is already in hand');
    });
});

describe('the Houses panel header counts the rooms the tile counts', () => {
    const DOJO = game.details['/house_rooms/dojo'];
    const GYM = { name: 'Gym', upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: 500 }] } };
    const LIBRARY = { name: 'Library', upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: 700 }] } };

    /** Wait for the redraw a press on a tile's checkbox ends in (it saves first) */
    const title = (text) => vi.waitFor(() => expect(housesPanel.titleEl.textContent).toBe(text));

    /** The checkbox on a room's tile, as drawn */
    const trackBox = (name) =>
        [...housesPanel.gridEl.children]
            .find((tile) => tile.title.startsWith(`${name} `))
            .querySelector('input[type="checkbox"]');

    beforeEach(() => {
        game.details['/house_rooms/gym'] = GYM;
        game.details['/house_rooms/library'] = LIBRARY;
        game.buildCost = { '/house_rooms/gym': 500, '/house_rooms/library': 700, '/house_rooms/dojo': 1000 };
    });
    afterEach(async () => {
        const { setRoomTracked } = await import('./house-affordability.js');
        for (const hrid of Object.keys(game.details)) await setRoomTracked(hrid, true);
        delete game.details['/house_rooms/gym'];
        delete game.details['/house_rooms/library'];
        delete game.buildCost;
        expect(game.details).toEqual({ '/house_rooms/dojo': DOJO });
    });

    test('a room switched off the count leaves the affordable count and the cheapest', async () => {
        const { affordableUpgrades } = await import('./house-affordability.js');
        // 800 coins cover the Gym (500) and the Library (700), not the Dojo (1000)
        detailText([{ itemHrid: '/items/coin', count: 800 }]);
        expect(housesPanel.titleEl.textContent).toBe('Houses — 2 affordable · cheapest Gym 500');

        // The player unticks the Gym on its tile: the real checkbox, which saves and redraws
        trackBox('Gym').click();
        await title('Houses — 1 affordable · cheapest Library 700');
        expect(trackBox('Gym').checked).toBe(false);
        // The same figures the Houses tile draws from
        const tile = affordableUpgrades({}, 800);
        expect(tile).toMatchObject({ affordable: 1, total: 2, cheapest: { name: 'Library', cost: 700 } });
        // The untracked room is still drawn, so it can be switched back on
        expect(housesPanel.gridEl.children).toHaveLength(3);

        // Every room switched off: nothing is counted, so the header names no cheapest
        trackBox('Library').click();
        await title('Houses — 0 affordable · cheapest Dojo 1000');
        trackBox('Dojo').click();
        await title('Houses');

        // Ticked again, it counts again
        trackBox('Gym').click();
        await title('Houses — 1 affordable · cheapest Gym 500');
        expect(trackBox('Gym').checked).toBe(true);
    });

    test('the detail pane opens on the cheapest counted room, not a cheaper one switched off', async () => {
        detailText([{ itemHrid: '/items/coin', count: 800 }]);
        trackBox('Gym').click();
        await title('Houses — 1 affordable · cheapest Library 700');
        // Nothing chosen by hand: the pane falls back to the cheapest room that counts
        housesPanel.selected = null;
        housesPanel._render();
        expect(housesPanel.detailEl.textContent).toContain('Library 0 → 1');
    });
});
