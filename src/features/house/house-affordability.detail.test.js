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
        getInventory: () => game.combined?.characterItems,
        getMarketListings: () => game.listings || [],
        getCurrentCharacterId: () => game.characterId ?? 'char1',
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
        // null is a database that could not be read; otherwise found or not
        tryGet: async (key) => {
            if (game.readFails) return null;
            return game.store?.has(key) ? { found: true, value: game.store.get(key) } : { found: false };
        },
        set: async (key, value) => {
            (game.writes ||= []).push([key, value]);
            (game.store ||= new Map()).set(key, value);
            return true;
        },
        // One read-change-write, as IndexedDB runs it: the stored value in, the next one out
        update: async (key, mutate) => {
            const store = (game.store ||= new Map());
            const next = mutate(store.has(key) ? store.get(key) : undefined, store.has(key));
            if (next === undefined) return { written: false, value: store.get(key) };
            (game.writes ||= []).push([key, next]);
            store.set(key, next);
            return { written: true, value: next };
        },
        getJSON: async (_k, _s, fallback) => fallback,
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));

const { housesPanel } = await import('./house-affordability.js');

/** Draw the real panel render against a given inventory and read what the detail pane says */
function detailText(items) {
    const bagged = items.map((item) => ({ itemLocationHrid: '/item_locations/inventory', ...item }));
    game.combined = { characterHouseRoomMap: {}, characterItems: bagged };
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

    test('the upgrade cost says when it leaves out a material with no price', () => {
        const items = [{ itemHrid: '/items/coin', count: 9000 }];
        // The build cost is stubbed at 1000; the goo has no price anywhere
        expect(detailText(items)).toContain('Upgrade cost 1000 (+1 unpriced)');

        game.prices['/items/mystery_goo'] = 10;
        const priced = detailText(items);
        expect(priced).toContain('Upgrade cost 1000');
        expect(priced).not.toContain('Upgrade cost 1000 (+');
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
        // The goo is at vendor price, so the figure is a floor
        expect(text).toContain('Missing materials cost ≥ 935');
        expect(text).toContain('Upgrade cost ≥ ');
        // The shortfall line has no unpriced part (the ask/bid figures above it may: no ask is quoted here)
        expect(text).not.toContain('935 (+');
    });

    test('a material with no quote on one side flags that side of the book, not the other', () => {
        // Lumber quoted on both sides; goo has an ask only, so the bid figure leaves it out
        game.prices = { '/items/birch_lumber': 2, '/items/mystery_goo': { ask: 10 } };
        const text = detailText([{ itemHrid: '/items/coin', count: 9000 }]);
        // 5000 coins + 300 lumber at 2 + 7 goo at 10 on the ask; the bid has no goo
        expect(text).toContain('5670 ask');
        expect(text).not.toContain('5670 ask (+');
        expect(text).toContain('5600 bid (+1 unpriced)');
    });

    test('a listed copy is not stock, and unclaimed buy-order fills are', () => {
        game.prices = { '/items/birch_lumber': 2, '/items/mystery_goo': 10 };
        game.listings = [{ itemHrid: '/items/mystery_goo', unclaimedItemCount: 7, isSell: false }];
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: 300, itemLocationHrid: '/item_locations/market_listing' },
            { itemHrid: '/items/birch_lumber', count: 100 },
        ]);
        game.listings = [];
        // 200 lumber short at 2; the goo is all bought
        expect(text).toContain('Missing materials cost about 400');
        expect(text).toContain('100 / 300');
        expect(text).toContain('7 / 7');
    });

    test.each([
        ['all in the bag', 300, 0, 'Enough birch_lumber in hand.', 'Every material is already in hand'],
        [
            'part unclaimed',
            260,
            40,
            'Enough birch_lumber, 40 to claim from your buy orders.',
            'Every material is ready once you claim your buy orders',
        ],
        [
            'all unclaimed',
            0,
            300,
            'Enough birch_lumber, 300 to claim from your buy orders.',
            'Every material is ready once you claim your buy orders',
        ],
        ['still short', 100, 40, 'Short 160 birch_lumber', 'Missing materials cost about'],
    ])('a claim is asked for where it is what makes enough: %s', (_, bag, bought, lineTitle, footer) => {
        game.prices = { '/items/birch_lumber': 2, '/items/mystery_goo': 10 };
        game.listings = [{ itemHrid: '/items/birch_lumber', unclaimedItemCount: bought, isSell: false }];
        const text = detailText([
            { itemHrid: '/items/coin', count: 9000 },
            { itemHrid: '/items/birch_lumber', count: bag },
            { itemHrid: '/items/mystery_goo', count: 7 },
        ]);
        game.listings = [];
        const titles = [...housesPanel.detailEl.querySelectorAll('[title]')].map((el) => el.title);
        expect(titles.filter((title) => title.startsWith(lineTitle))).toHaveLength(1);
        expect(text).toContain(footer);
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
        // The Dojo's cost has an unpriced material here, so it is never named the cheapest
        await title('Houses — 0 affordable');
        trackBox('Dojo').click();
        await title('Houses');

        // Ticked again, it counts again
        trackBox('Gym').click();
        await title('Houses — 1 affordable · cheapest Gym 500');
        expect(trackBox('Gym').checked).toBe(true);
    });

    test('a room whose cost has an unpriced material is never named the cheapest', async () => {
        // The Dojo (300) is cheaper than the Gym (500) by its figure, but its goo has no price
        game.buildCost['/house_rooms/dojo'] = 300;
        detailText([{ itemHrid: '/items/coin', count: 800 }]);
        expect(housesPanel.titleEl.textContent).toBe('Houses — 2 affordable · cheapest Gym 500');
        // With the only fully priced rooms switched off, no room is named
        trackBox('Gym').click();
        await title('Houses — 1 affordable · cheapest Library 700');
        trackBox('Library').click();
        await title('Houses — 0 affordable');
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

describe('the Houses panel holds its checkboxes while the saved list cannot be read', () => {
    const KEY = 'housesUntracked_char2';
    const GYM = { name: 'Gym', upgradeCostsMap: { 1: [{ itemHrid: '/items/coin', count: 500 }] } };
    const gymBox = () =>
        [...housesPanel.gridEl.children]
            .find((tile) => tile.title.startsWith('Gym '))
            .querySelector('input[type="checkbox"]');
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    let warn;
    beforeEach(() => {
        game.details['/house_rooms/gym'] = GYM;
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(async () => {
        const { loadUntrackedRooms, setRoomTracked } = await import('./house-affordability.js');
        game.readFails = false;
        game.store = new Map();
        delete game.characterId;
        await loadUntrackedRooms();
        for (const hrid of Object.keys(game.details)) await setRoomTracked(hrid, true);
        delete game.details['/house_rooms/gym'];
        warn.mockRestore();
    });

    test('a failed read, then an untick, leaves the stored list as it was', async () => {
        const { loadUntrackedRooms, isRoomTracked } = await import('./house-affordability.js');
        // The player had switched the Dojo and the Library off; this load the database does not answer
        const stored = ['/house_rooms/dojo', '/house_rooms/library'];
        game.store = new Map([[KEY, stored]]);
        game.readFails = true;
        // Arriving on this character (a switch, or a page load): the list on screen until now was not theirs
        game.characterId = 'char2';
        await loadUntrackedRooms();
        game.writes = [];

        detailText([{ itemHrid: '/items/coin', count: 800 }]);
        expect(gymBox().checked).toBe(true);
        gymBox().click();
        await settle();
        await settle();

        expect(game.writes).toEqual([]);
        expect(game.store.get(KEY)).toEqual(stored);
        // The box is back as it was, and the room still counts
        expect(gymBox().checked).toBe(true);
        expect(isRoomTracked('/house_rooms/gym')).toBe(true);
        expect(warn.mock.calls.some(([line]) => String(line).startsWith('[Houses] '))).toBe(true);

        // The database answers again: the press retried the read, so the stored list is on screen
        game.readFails = false;
        gymBox().click();
        await settle();
        await settle();
        expect(isRoomTracked('/house_rooms/dojo')).toBe(false);
        // And the next untick adds to it instead of replacing it
        if (gymBox().checked) {
            gymBox().click();
            await settle();
            await settle();
        }
        expect(new Set(game.store.get(KEY))).toEqual(new Set([...stored, '/house_rooms/gym']));
    });
});
