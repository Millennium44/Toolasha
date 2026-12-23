import { describe, test, expect, afterEach, beforeEach, vi } from 'vitest';

const roomDetails = {
    '/house_rooms/dojo': { name: 'Dojo' },
    '/house_rooms/gym': { name: 'Gym' },
};

// Mutable so the character-switch race test can move the active character
// mid-flight, the way a real switch does.
let currentCharacterId = 'char1';

// What the Houses tile reads: the rooms the character has, and the coins the
// affordability comparison is against
const game = vi.hoisted(() => ({
    combined: {},
    rows: {},
    settingListeners: {},
    gameListeners: {},
    noPrice: new Set(),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1000,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: (key, callback) => {
            (game.settingListeners[key] ||= []).push(callback);
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ houseRoomDetailMap: roomDetails }),
        getCombinedData: () => game.combined,
        // The untracked list is keyed per character, and the module asks to be
        // told when that changes
        getCurrentCharacterId: () => currentCharacterId,
        getCurrentCharacterGameMode: () => 'standard',
        on: (event, handler) => {
            (game.gameListeners[event] ||= []).push(handler);
        },
        off: () => {},
    },
}));

// Cumulative cost to reach a level: 100 per level for the dojo, 1000 for the gym
vi.mock('../../utils/house-cost-calculator.js', () => ({
    calculateHouseBuildCost: (hrid, level) => (hrid === '/house_rooms/dojo' ? 100 : 1000) * level,
    // A material the market and the vendor both leave without a price comes back as 0
    materialUnitPrice: (hrid) => (game.noPrice.has(hrid) ? 0 : 1),
    vendorPricedNames: (materials) => (materials || []).map((m) => m.itemHrid).filter((h) => game.vendor?.has(h)),
    vendorPriceNote: (names) => `vendor: ${names.join(', ')}`,
}));
vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (definition) => {
        game.rows[definition.key] = definition;
    },
}));
vi.mock('../../utils/formatters.js', () => ({ formatLargeNumber: (n) => String(n) }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // ask/bid genuinely differ, so a call site that forwards `side` incorrectly
    // (e.g. through an unrecognised `context` that always resolves to ask) is
    // caught by asserting the two actually differ.
    // A house is bought, so a custom price set for the buying side must be the one read
    getItemPrice: (_hrid, options = {}) => (options.side !== 'buy' ? 0 : options.mode === 'bid' ? 2 : 1),
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {} }));
// Per-key data and per-key artificial delays, so a race test can make one
// character's read resolve after another's despite starting first.
const storageState = vi.hoisted(() => ({ data: new Map(), delays: new Map() }));

vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        getJSON: async (_k, _s, fallback) => fallback,
        setJSON: async () => true,
        get: async (key, _s, fallback = null) => {
            const delay = storageState.delays.get(key);
            if (delay) await delay;
            return storageState.data.has(key) ? storageState.data.get(key) : fallback;
        },
        // The checked read the untracked list uses: found or not, never a default
        tryGet: async (key) => {
            const delay = storageState.delays.get(key);
            if (delay) await delay;
            // `failRead` is a database that cannot be read at all
            if (storageState.failRead) return null;
            return storageState.data.has(key)
                ? { found: true, value: storageState.data.get(key) }
                : { found: false, value: undefined };
        },
        set: async (key, value) => {
            storageState.data.set(key, value);
            return true;
        },
        // One read-change-write, as IndexedDB runs it; `failUpdate` is a transaction that did not commit
        update: async (key, mutate) => {
            if (storageState.failUpdate) return null;
            const found = storageState.data.has(key);
            const next = mutate(found ? storageState.data.get(key) : undefined, found);
            if (next === undefined) return { written: false, value: storageState.data.get(key) };
            storageState.data.set(key, next);
            return { written: true, value: next };
        },
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));

const {
    housesPanel,
    cheapestPricedRoom,
    nextLevelCost,
    affordableUpgrades,
    roomUpgrades,
    setRoomTracked,
    isRoomTracked,
    materialsCost,
    loadUntrackedRooms,
    untrackedRooms,
} = await import('./house-affordability.js');

// The declined-room set lives in module state and is shared by every test in
// this file: declining a room, or loading a character whose saved list has one,
// leaves it declined for whatever runs next (and the affordability counts read
// straight off it). Start every test from "saving for every room".
beforeEach(async () => {
    for (const houseRoomHrid of [...untrackedRooms()]) await setRoomTracked(houseRoomHrid, true);
});

describe('nextLevelCost', () => {
    test('is the difference between two cumulative totals, not a cumulative total', () => {
        // The calculator returns the cost of getting to a level from nothing;
        // charging that for one upgrade would overstate it several times over
        expect(nextLevelCost('/house_rooms/dojo', 3)).toBe(100);
    });

    test('a maxed room has nothing left to buy', () => {
        expect(nextLevelCost('/house_rooms/dojo', 8)).toBe(0);
        expect(nextLevelCost('/house_rooms/dojo', 9)).toBe(0);
    });

    test('an unpriceable upgrade counts as nothing rather than negative', () => {
        expect(nextLevelCost('/house_rooms/unknown', 0)).toBeGreaterThanOrEqual(0);
    });
});

describe('affordableUpgrades', () => {
    const rooms = { '/house_rooms/dojo': { level: 3 }, '/house_rooms/gym': { level: 2 } };

    test('counts rooms you have not bought yet', () => {
        // characterHouseRoomMap holds only rooms already bought. A character
        // with one maxed room and the rest unbuilt has fifteen upgrades to
        // consider, not none — reading only the owned map showed nothing at all
        const onlyOwned = { '/house_rooms/dojo': { level: 8 } };
        const result = affordableUpgrades(onlyOwned, 100000);
        expect(result.total).toBe(1);
        expect(result.cheapest).toEqual({ name: 'Gym', cost: 1000 });
    });

    test('counts each upgrade against your coins on its own', () => {
        // Dojo's next level is 100, the gym's is 1000
        expect(affordableUpgrades(rooms, 500)).toMatchObject({ affordable: 1, total: 2 });
        expect(affordableUpgrades(rooms, 5000)).toMatchObject({ affordable: 2, total: 2 });
        expect(affordableUpgrades(rooms, 50)).toMatchObject({ affordable: 0, total: 2 });
    });

    test('names the cheapest upgrade', () => {
        expect(affordableUpgrades(rooms, 0).cheapest).toEqual({ name: 'Dojo', cost: 100 });
    });

    test('maxed rooms are not counted as upgrades you declined', () => {
        const maxed = { '/house_rooms/dojo': { level: 8 }, '/house_rooms/gym': { level: 8 } };
        expect(affordableUpgrades(maxed, 0).total).toBe(0);
    });

    test('a room at level zero still has a next level', () => {
        expect(affordableUpgrades({ '/house_rooms/dojo': { level: 0 } }, 100).affordable).toBe(1);
    });

    test('a character who owns nothing still sees every room', () => {
        // The common case for a new character, and the one that used to draw a
        // blank row
        expect(affordableUpgrades(null, 100000)).toMatchObject({ affordable: 2, total: 2 });
    });
});

describe('a room whose next level has a material with no price', () => {
    const rooms = { '/house_rooms/dojo': { level: 3 }, '/house_rooms/gym': { level: 2 } };
    const costs = {
        4: [
            { itemHrid: '/items/coin', count: 100 },
            { itemHrid: '/items/mystery', count: 5 },
        ],
    };

    afterEach(() => {
        game.noPrice.clear();
        delete roomDetails['/house_rooms/dojo'].upgradeCostsMap;
    });

    test('is not called affordable on the part of its cost that could be priced', () => {
        roomDetails['/house_rooms/dojo'].upgradeCostsMap = costs;
        game.noPrice.add('/items/mystery');

        // The dojo's figure (100) is under the coins held, but it leaves a material out: only the gym is a claim
        expect(affordableUpgrades(rooms, 5000)).toMatchObject({ affordable: 1, total: 2 });
        expect(affordableUpgrades(rooms, 50)).toMatchObject({ affordable: 0, total: 2 });
    });

    test('is listed as part-priced and not affordable', () => {
        roomDetails['/house_rooms/dojo'].upgradeCostsMap = costs;
        game.noPrice.add('/items/mystery');

        const dojo = roomUpgrades(rooms, 100000).find((room) => room.hrid === '/house_rooms/dojo');

        expect(dojo).toMatchObject({ unpriced: 1, affordable: false });
    });

    test('a priced material is not flagged, and coins are never unpriced', () => {
        roomDetails['/house_rooms/dojo'].upgradeCostsMap = costs;

        expect(roomUpgrades(rooms, 100000).find((room) => room.hrid === '/house_rooms/dojo')).toMatchObject({
            unpriced: 0,
            affordable: true,
        });
        expect(affordableUpgrades(rooms, 5000)).toMatchObject({ affordable: 2, total: 2 });
    });
});

describe('the cheapest room needs a fully priced cost', () => {
    const rooms = { '/house_rooms/dojo': { level: 3 }, '/house_rooms/gym': { level: 2 } };
    const withMaterials = (dojo, gym) => {
        roomDetails['/house_rooms/dojo'].upgradeCostsMap = { 4: dojo };
        roomDetails['/house_rooms/gym'].upgradeCostsMap = { 3: gym };
    };

    afterEach(() => {
        delete roomDetails['/house_rooms/dojo'].upgradeCostsMap;
        delete roomDetails['/house_rooms/gym'].upgradeCostsMap;
        game.noPrice.clear();
    });

    test('a room with an unpriced material is skipped for the next cheapest', () => {
        withMaterials([{ itemHrid: '/items/mystery', count: 2 }], [{ itemHrid: '/items/cheese', count: 2 }]);
        game.noPrice.add('/items/mystery');
        // The dojo is the cheaper by its figure, but that figure leaves the mystery item out
        expect(affordableUpgrades(rooms, 0).cheapest).toEqual({ name: 'Gym', cost: 1000 });
        expect(cheapestPricedRoom(roomUpgrades(rooms, 0))).toMatchObject({ name: 'Gym' });
        // Still counted as an upgrade
        expect(affordableUpgrades(rooms, 0).total).toBe(2);
    });

    test('coins are not a material to price', () => {
        withMaterials([{ itemHrid: '/items/coin', count: 100 }], [{ itemHrid: '/items/cheese', count: 2 }]);
        game.noPrice.add('/items/coin');
        expect(affordableUpgrades(rooms, 0).cheapest).toEqual({ name: 'Dojo', cost: 100 });
    });

    test('when every room has an unpriced material nothing is named', () => {
        withMaterials([{ itemHrid: '/items/mystery', count: 2 }], [{ itemHrid: '/items/mystery', count: 1 }]);
        game.noPrice.add('/items/mystery');
        expect(affordableUpgrades(rooms, 0).cheapest).toBeNull();
        expect(cheapestPricedRoom(roomUpgrades(rooms, 0))).toBeNull();
    });
});

describe('rooms you are not saving for', () => {
    const rooms = { '/house_rooms/dojo': { level: 3 }, '/house_rooms/gym': { level: 2 } };

    afterEach(async () => {
        await setRoomTracked('/house_rooms/gym', true);
        await setRoomTracked('/house_rooms/dojo', true);
    });

    test('an untracked room leaves both halves of the count', () => {
        // Not "1 of 2 affordable" with the gym permanently unaffordable — a room
        // you have declined is not one you are failing to afford, and leaving it
        // in the denominator makes the figure about somebody else's character
        expect(affordableUpgrades(rooms, 500)).toMatchObject({ affordable: 1, total: 2 });

        return setRoomTracked('/house_rooms/gym', false).then(() => {
            expect(affordableUpgrades(rooms, 500)).toMatchObject({ affordable: 1, total: 1 });
        });
    });

    test('and it stops being the cheapest, since it is not a candidate', async () => {
        await setRoomTracked('/house_rooms/dojo', false);

        expect(affordableUpgrades(rooms, 5000).cheapest).toEqual({ name: 'Gym', cost: 1000 });
    });

    test('everything counts until told otherwise', () => {
        expect(isRoomTracked('/house_rooms/dojo')).toBe(true);
        expect(isRoomTracked('/house_rooms/anything')).toBe(true);
    });

    test('switching one back on restores it', async () => {
        await setRoomTracked('/house_rooms/gym', false);
        await setRoomTracked('/house_rooms/gym', true);

        expect(affordableUpgrades(rooms, 5000).total).toBe(2);
    });
});

describe('a character switch mid-read', () => {
    afterEach(() => {
        currentCharacterId = 'char1';
        storageState.data.clear();
        storageState.delays.clear();
    });

    test('a slow read for the departed character does not overwrite the arriving one', async () => {
        // char1's read is artificially slow (imagine a legacy-adoption check or
        // a busy IndexedDB transaction); char2's is instant. Both
        // `character_initialized`/`character_switched` handlers fire
        // unawaited, so char2's call can finish and render before char1's
        // stale answer comes back.
        storageState.data.set('housesUntracked_char1', ['/house_rooms/dojo']);
        storageState.data.set('housesUntracked_char2', ['/house_rooms/gym']);
        storageState.delays.set('housesUntracked_char1', new Promise((resolve) => setTimeout(resolve, 20)));

        currentCharacterId = 'char1';
        const staleRead = loadUntrackedRooms();

        // Flush microtasks so char1's call runs past `await storage.ready` and
        // computes its scoped key (`characterKey()`, live off
        // `getCurrentCharacterId()`) *while it is still the active character*,
        // then parks on the delayed `storage.get`. Without this flush the
        // character flip below would happen before char1's call ever reaches
        // that computation, and both calls would end up reading char2's key —
        // masking the bug this test exists to catch.
        await new Promise((resolve) => setTimeout(resolve, 0));

        currentCharacterId = 'char2';
        await loadUntrackedRooms();

        expect(isRoomTracked('/house_rooms/gym')).toBe(false);
        expect(isRoomTracked('/house_rooms/dojo')).toBe(true);

        // Let char1's late answer land. It must not clobber char2's set.
        await staleRead;

        expect(isRoomTracked('/house_rooms/gym')).toBe(false);
        expect(isRoomTracked('/house_rooms/dojo')).toBe(true);
    });
});

describe('a room switched in another tab', () => {
    afterEach(() => {
        currentCharacterId = 'char1';
        storageState.data.clear();
        storageState.failUpdate = false;
        storageState.failRead = false;
    });

    test('a read that started before an untick does not put the older stored list back over it', async () => {
        storageState.data.set('housesUntracked_char1', []);
        await loadUntrackedRooms();

        // A second load (character_initialized firing after the module-scope one) is parked mid-read
        let release;
        storageState.delays.set('housesUntracked_char1', new Promise((resolve) => (release = resolve)));
        const slowLoad = loadUntrackedRooms();
        await new Promise((resolve) => setTimeout(resolve, 0));

        // The player unticks while it is in flight; that save lands
        storageState.delays.clear();
        await setRoomTracked('/house_rooms/dojo', false);
        expect(isRoomTracked('/house_rooms/dojo')).toBe(false);

        // The parked read answers with the list as it was before the untick
        storageState.data.set('housesUntracked_char1', []);
        release();
        await slowLoad;

        expect(isRoomTracked('/house_rooms/dojo')).toBe(false);
    });

    test('an untick here keeps the room another tab unticked since this tab read the list', async () => {
        // This tab read a list with nothing switched off
        storageState.data.set('housesUntracked_char1', []);
        await loadUntrackedRooms();
        expect(isRoomTracked('/house_rooms/gym')).toBe(true);

        // Another tab on the same character switches the Gym off; this tab still holds the old list
        storageState.data.set('housesUntracked_char1', ['/house_rooms/gym']);

        // This tab switches the Dojo off
        await setRoomTracked('/house_rooms/dojo', false);

        // Both stay off on disk, and this tab now shows the other tab's change too
        expect(new Set(storageState.data.get('housesUntracked_char1'))).toEqual(
            new Set(['/house_rooms/gym', '/house_rooms/dojo'])
        );
        expect(isRoomTracked('/house_rooms/gym')).toBe(false);
        expect(isRoomTracked('/house_rooms/dojo')).toBe(false);

        // Ticking the Dojo back on here leaves the other tab's Gym alone
        await setRoomTracked('/house_rooms/dojo', true);
        expect(storageState.data.get('housesUntracked_char1')).toEqual(['/house_rooms/gym']);
    });

    test('a save that does not land shows what is stored, not the change', async () => {
        storageState.data.set('housesUntracked_char1', ['/house_rooms/gym']);
        await loadUntrackedRooms();
        storageState.failUpdate = true;
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            expect(await setRoomTracked('/house_rooms/dojo', false)).toBe(false);
            await vi.waitFor(() => expect(isRoomTracked('/house_rooms/dojo')).toBe(true));
            expect(isRoomTracked('/house_rooms/gym')).toBe(false);
            expect(storageState.data.get('housesUntracked_char1')).toEqual(['/house_rooms/gym']);
        } finally {
            error.mockRestore();
        }
    });

    test('a save that does not land is taken back even when the list cannot be read again', async () => {
        storageState.data.set('housesUntracked_char1', ['/house_rooms/gym']);
        await loadUntrackedRooms();
        // The database stops answering: the save fails and so does the read that would show what is stored
        storageState.failUpdate = true;
        storageState.failRead = true;
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            expect(await setRoomTracked('/house_rooms/dojo', false)).toBe(false);
            expect(await setRoomTracked('/house_rooms/gym', true)).toBe(false);
            await new Promise((resolve) => setTimeout(resolve, 0));
            // Neither change reached the disk, so neither shows
            expect(isRoomTracked('/house_rooms/dojo')).toBe(true);
            expect(isRoomTracked('/house_rooms/gym')).toBe(false);
            expect(storageState.data.get('housesUntracked_char1')).toEqual(['/house_rooms/gym']);
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
    });

    test('two presses of one room that both fail show the room as it is on disk', async () => {
        storageState.data.set('housesUntracked_char1', []);
        await loadUntrackedRooms();
        storageState.failUpdate = true;
        storageState.failRead = true;
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            // Untick, then tick again before the first save answers
            const first = setRoomTracked('/house_rooms/dojo', false);
            const second = setRoomTracked('/house_rooms/dojo', true);
            expect(await first).toBe(false);
            expect(await second).toBe(false);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(isRoomTracked('/house_rooms/dojo')).toBe(true);
            expect(storageState.data.get('housesUntracked_char1')).toEqual([]);
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
    });
});

// JHouse's room → skill associations moved to `utils/room-skills.js`, which both
// this panel and the equipment savings row now draw their icons from; the tests
// for them went with it

describe('both sides of the book', () => {
    const materials = [
        { itemHrid: '/items/birch_lumber', count: 300 },
        { itemHrid: '/items/coin', count: 5000 },
    ];

    test('coins count at face value rather than being looked up', () => {
        // A coin has no bid and no ask; dropping it would understate the level
        // by exactly the coin part
        expect(materialsCost(materials, 'ask')).toBe(300 + 5000);
    });

    test('nothing to price is nothing, not NaN', () => {
        expect(materialsCost([], 'ask')).toBe(0);
        expect(materialsCost(null, 'bid')).toBe(0);
        expect(materialsCost([{ itemHrid: '/items/x' }], 'ask')).toBe(0);
    });

    test('bid actually prices at bid, not silently at ask', () => {
        // Regression: `priceOfMaterial` used to call `getItemPrice` with
        // `{ context: 'cost', side }`, a context `getPricingMode` does not
        // recognise, so it always fell through to its 'ask' default and the
        // bid column matched the ask column on every room.
        const priced = [{ itemHrid: '/items/birch_lumber', count: 300 }];
        expect(materialsCost(priced, 'bid')).not.toBe(materialsCost(priced, 'ask'));
        expect(materialsCost(priced, 'bid')).toBe(300 * 2);
    });

    test('materials are priced as a purchase, so a buy-side custom price applies', () => {
        // The mock only answers a call that names side: 'buy' (house-cost-calculator does the same)
        expect(materialsCost([{ itemHrid: '/items/birch_lumber', count: 10 }], 'ask')).toBe(10);
    });
});

/**
 * The Houses tile's `version()`.
 *
 * The overlay redraws every visible tile once a second and skips a row whose
 * version has not moved. This row's render walks every room in the game and
 * prices each one's next level, so the memo is worth having — and worth being
 * exact about, since a room built or a coin spent has to show.
 */
describe('the Houses tile summarises its own inputs', () => {
    const version = () => game.rows.houses.version();

    afterEach(() => {
        game.combined = {};
    });

    test("the game's value map arriving moves it, with the rooms and coins untouched", () => {
        game.combined = { characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 } } };
        const before = version();
        game.gameListeners.market_item_values_updated.forEach((handler) => handler({}));
        expect(version()).not.toBe(before);
    });

    test('no house data at all is one settled version', () => {
        game.combined = {};
        expect(version()).toBe('blank');
        expect(version()).toBe(version());
    });

    test('it holds still while the rooms and the coins do', () => {
        game.combined = {
            characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 } },
            characterItems: [{ itemHrid: '/items/coin', count: 500 }],
        };
        expect(version()).toBe(version());
    });

    test('a level gained moves it', () => {
        game.combined = {
            characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 } },
            characterItems: [{ itemHrid: '/items/coin', count: 500 }],
        };
        const before = version();

        game.combined = {
            characterHouseRoomMap: { '/house_rooms/dojo': { level: 3 } },
            characterItems: [{ itemHrid: '/items/coin', count: 500 }],
        };
        expect(version()).not.toBe(before);
    });

    test('coins moving moves it, because the whole tile is a comparison against them', () => {
        game.combined = {
            characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 } },
            characterItems: [{ itemHrid: '/items/coin', count: 500 }],
        };
        const before = version();

        game.combined = {
            characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 } },
            characterItems: [{ itemHrid: '/items/coin', count: 5_000_000 }],
        };
        expect(version()).not.toBe(before);
    });

    test('so does saying you are no longer saving for a room', () => {
        game.combined = {
            characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 } },
            characterItems: [{ itemHrid: '/items/coin', count: 500 }],
        };
        // The move under test is tracked → untracked, so state the starting
        // point explicitly rather than leaning on the file-wide reset
        setRoomTracked('/house_rooms/gym', true);
        const before = version();

        setRoomTracked('/house_rooms/gym', false);
        expect(version()).not.toBe(before);
        setRoomTracked('/house_rooms/gym', true);
    });
});

describe('the Houses tile follows the pricing settings', () => {
    const version = () => game.rows.houses.version();
    const KEYS = ['profitCalc_pricingMode', 'profitCalc_patientTickBuy', 'profitCalc_patientTickSell'];

    afterEach(() => {
        game.combined = {};
        housesPanel.panel = null;
    });

    test.each(KEYS)('a change of %s re-counts the tile and redraws an open panel', (key) => {
        game.combined = { characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 } } };
        const before = version();
        const render = vi.spyOn(housesPanel, '_render').mockImplementation(() => {});
        housesPanel.panel = {};
        try {
            expect(game.settingListeners[key]).toHaveLength(1);
            game.settingListeners[key][0]('hybrid');
            expect(render).toHaveBeenCalledTimes(1);
            expect(version()).not.toBe(before);

            // A closed panel has nothing to redraw
            housesPanel.panel = null;
            game.settingListeners[key][0]('optimistic');
            expect(render).toHaveBeenCalledTimes(1);
        } finally {
            render.mockRestore();
        }
    });
});

describe('a room level counted at a vendor price', () => {
    const rooms = { '/house_rooms/dojo': { level: 3 }, '/house_rooms/gym': { level: 2 } };

    beforeEach(() => {
        roomDetails['/house_rooms/dojo'].upgradeCostsMap = { 4: [{ itemHrid: '/items/goo', count: 2 }] };
        game.vendor = new Set(['/items/goo']);
    });

    afterEach(() => {
        delete roomDetails['/house_rooms/dojo'].upgradeCostsMap;
        delete game.vendor;
    });

    test('the count and the cheapest keep the figure and say what they lean on', () => {
        const result = affordableUpgrades(rooms, 5000);
        expect(result).toMatchObject({ affordable: 2, vendorAffordable: 1 });
        expect(result.cheapest).toEqual({ name: 'Dojo', cost: 100, vendorPriced: ['/items/goo'] });
    });

    test('the room list marks that room alone', () => {
        const list = roomUpgrades(rooms, 5000);
        expect(list.map((room) => [room.name, room.vendorPriced])).toEqual([
            ['Dojo', ['/items/goo']],
            ['Gym', []],
        ]);
    });
});
