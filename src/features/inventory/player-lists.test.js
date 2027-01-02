/**
 * @vitest-environment happy-dom
 *
 * The lists another script on the page may edit, driven through the real Watchlist, Equipment Watch and price
 * panel: what each call changes in memory and storage, what it leaves alone, and that nothing is written over a
 * list that has not been read back.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const ME = '32030';
const SWORD = '/items/cheese_sword';
const SCALE = '/items/dragon_scale';

const game = vi.hoisted(() => ({
    characterId: '32030',
    switching: false,
    settings: { market_pooledHistory: true, watchlist: true },
    handlers: {},
    prices: {},
    items: {
        '/items/cheese_sword': { name: 'Cheese Sword', equipmentDetail: { type: '/equipment_types/main_hand' } },
        '/items/dragon_scale': { name: 'Dragon Scale' },
        '/items/milk': { name: 'Milk' },
    },
}));

const storageMock = vi.hoisted(() => {
    const kept = new Map();
    const at = (key, store = 'settings') => kept.get(`${store}:${key}`);
    const put = async (key, value, store = 'settings', _now, options = {}) => {
        if (storageMock.down) return false;
        const folded = options?.fold ? options.fold(at(key, store), value) : undefined;
        kept.set(`${store}:${key}`, structuredClone(folded === undefined ? value : folded));
        return true;
    };
    return {
        kept,
        down: false,
        gate: null,
        ready: Promise.resolve(true),
        get: async (key, store, fallback = null) => at(key, store) ?? fallback,
        getJSON: async (key, store, fallback = null) => at(key, store) ?? fallback,
        tryGet: async (key, store) => {
            if (storageMock.gate) await storageMock.gate;
            if (storageMock.down) return null;
            const value = at(key, store);
            return value === undefined ? { found: false, value: null } : { found: true, value: structuredClone(value) };
        },
        set: put,
        setJSON: put,
        updateMany: async () => ({ values: {}, written: [] }),
        delete: async () => true,
        getAllKeys: async () => [],
        flushAll: async () => {},
    };
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => '32030',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 9000,
        getSetting: (id) => game.settings[id] ?? false,
        getSettingValue: (id, fallback) => game.settings[id] ?? fallback,
        onSettingChange: () => () => {},
        offSettingChange: () => {},
        isFeatureEnabled: () => false,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getIsCharacterSwitching: () => game.switching,
        getItemDetails: (hrid) => game.items[hrid] || null,
        getInitClientData: () => ({ itemDetailMap: game.items, actionDetailMap: {} }),
        getInventory: () => [],
        getEquipment: () => new Map(),
        on: (event, handler) => (game.handlers[event] ??= []).push(handler),
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { on: () => {}, off: () => {}, isLoaded: () => false, getPrice: () => null, marketData: {} },
}));
vi.mock('../market/mooket/market-price-store.js', () => ({
    default: {
        initialize: async () => {},
        cleanup: () => {},
        onChange: () => () => {},
        ingestSnapshot: () => {},
        get: (hrid) => game.prices[hrid] || null,
    },
}));
vi.mock('../market/mooket/market-history-api.js', () => ({
    default: { connect: () => {}, disconnect: () => {}, report: () => {}, fetchHistory: async () => [] },
}));

const { default: lists } = await import('./player-lists.js');
const { watchlistPanel, flushWatchlistWrites, unwatchItem, default: watchlist } = await import('./watchlist.js');
const { equipmentSavingsPanel, watchTarget, cycleTargetNoSell, setRoutePin, resetEquipmentSavings } =
    await import('./equipment-savings-row.js');
const { flushSavingsWrites } = await import('../../utils/equipment-savings.js');
const { default: pricePanel, noteWatchedTargetReached } = await import('../market/mooket/index.js');

const stored = (base, id = game.characterId) => storageMock.kept.get(`settings:${base}_${id}`);
const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushWatchlistWrites();
    await flushSavingsWrites();
};

/** A page load for one character over what storage holds */
async function login(id = ME, records = {}) {
    pricePanel.disable();
    watchlist.cleanup();
    resetEquipmentSavings();
    game.characterId = id;
    for (const [base, value] of Object.entries(records)) storageMock.kept.set(`settings:${base}_${id}`, value);
    await Promise.all((game.handlers.character_initialized || []).map((handler) => handler()));
    await pricePanel.initialize();
    await settle();
}

beforeEach(async () => {
    storageMock.kept.clear();
    storageMock.down = false;
    storageMock.gate = null;
    game.switching = false;
    game.settings.market_pooledHistory = true;
    game.settings.watchlist = true;
    game.prices = { [SCALE]: { ask: 71000, bid: 65000, at: 5 } };
    await login();
});

afterEach(() => {
    watchlistPanel.hide();
    equipmentSavingsPanel.hide();
    document.body.innerHTML = '';
});

describe('watching', () => {
    test('adds a row, redraws the open panel, and takes that row off again', async () => {
        watchlistPanel.show();
        const added = lists.watch(ME, SCALE);
        expect(added).toMatchObject({ ok: true, added: true, row: { hrid: SCALE, source: null } });
        expect(watchlistPanel.panel.textContent).toContain('Dragon Scale');
        await settle();
        expect(stored('watchlist').entries.map((entry) => entry.hrid)).toEqual([SCALE]);

        expect(lists.unwatch(ME, SCALE, 0, added.row.addedAt)).toMatchObject({ ok: true, removed: true });
        await settle();
        expect(stored('watchlist').entries).toEqual([]);
        expect(stored('watchlist').removed).toHaveProperty([SCALE]);
    });

    test('a row already there keeps its stamp and its set, and an undo never takes it', async () => {
        const mine = { hrid: SCALE, name: 'Dragon Scale', source: 'zones:/actions/combat/den', addedAt: 7 };
        await login(ME, { watchlist: { entries: [mine], zones: {}, chests: {} } });
        expect(lists.watch(ME, SCALE)).toEqual({ ok: true, added: false, row: mine });
        expect(lists.unwatch(ME, SCALE, 0, 7)).toEqual({ ok: false, why: 'changed' });
        expect(lists.unwatch(ME, SCALE, 0, 8)).toEqual({ ok: false, why: 'changed' });
        expect(lists.read(ME).watchlist.rows).toEqual([mine]);
    });

    test('the +5 and the +0 of one item are two rows', () => {
        lists.watch(ME, SWORD, 5);
        lists.watch(ME, SWORD);
        expect(lists.unwatch(ME, SWORD, 5).was.name).toBe('Cheese Sword +5');
        expect(lists.read(ME).watchlist.rows.map((row) => row.name)).toEqual(['Cheese Sword']);
        expect(lists.unwatch(ME, SWORD, 5)).toEqual({ ok: true, removed: false, was: null });
    });

    test('a row the player took off and put back is theirs', async () => {
        const { row } = lists.watch(ME, SCALE);
        unwatchItem(SCALE);
        const again = lists.watch(ME, SCALE).row;
        expect(again.addedAt).toBeGreaterThan(row.addedAt);
        expect(lists.unwatch(ME, SCALE, 0, row.addedAt)).toEqual({ ok: false, why: 'changed' });
    });
});

describe('price targets', () => {
    test('sets either side, answers what was there, and puts it back', async () => {
        expect(lists.setPriceTarget(ME, SCALE, 0, 'ask', 70000)).toEqual({ ok: true, pinAdded: true, was: null });
        expect(lists.setPriceTarget(ME, SCALE, 0, 'bid', 90000)).toEqual({
            ok: true,
            pinAdded: false,
            was: { side: 'ask', price: 70000 },
        });
        await settle();
        expect(stored('mooketWatchlist')).toMatchObject([
            { key: `${SCALE}:0`, ask: 71000, bid: 65000, target: { side: 'bid', price: 90000 } },
        ]);
        expect(pricePanel.chipRow.textContent).toContain('90');

        expect(lists.removePriceTarget(ME, SCALE, 0, true).was).toEqual({ side: 'bid', price: 90000 });
        await settle();
        expect(stored('mooketWatchlist')).toEqual([]);
        expect(pricePanel.chipRow.children).toHaveLength(0);
    });

    test("a pin of the player's keeps its place and starting price when its target is taken off", async () => {
        const pins = [
            { key: '/items/milk:0', ask: 5, bid: 4, at: 1 },
            { key: `${SCALE}:0`, ask: 1000, bid: 900, at: 1 },
        ];
        await login(ME, { mooketWatchlist: pins });
        expect(lists.setPriceTarget(ME, SCALE, 0, 'ask', 70000)).toMatchObject({ pinAdded: false, was: null });
        lists.removePriceTarget(ME, SCALE, 0);
        await settle();
        expect(stored('mooketWatchlist')).toMatchObject(pins);
        expect(stored('mooketWatchlist')[1]).not.toHaveProperty('target');
    });

    test('a full list, an unusable target and a missing item change nothing', async () => {
        const pins = Array.from({ length: 99 }, (_, i) => ({ key: `/items/x${i}:0`, ask: 1, bid: 1, at: 1 }));
        await login(ME, { mooketWatchlist: pins });
        expect(lists.setPriceTarget(ME, SCALE, 0, 'ask', 70000)).toEqual({ ok: false, why: 'full' });
        for (const target of [
            ['ask', 0],
            ['ask', NaN],
            ['under', 5],
        ]) {
            expect(lists.setPriceTarget(ME, SCALE, 0, ...target)).toEqual({ ok: false, why: 'no such target' });
        }
        expect(lists.setPriceTarget(ME, '/items/gone', 0, 'ask', 5)).toEqual({ ok: false, why: 'no such item' });
        expect(lists.read(ME).priceTargets.rows).toHaveLength(99);
    });

    test('is refused by name while the price panel is off', () => {
        game.settings.market_pooledHistory = false;
        expect(lists.setPriceTarget(ME, SCALE, 0, 'ask', 5)).toEqual({ ok: false, why: 'price history is off' });
        expect(lists.read(ME)).toMatchObject({ ok: true, priceTargets: { ok: false }, watchlist: { ok: true } });
    });

    describe('beside another tab', () => {
        const pin = (hrid, side, price) => ({ key: `${hrid}:0`, ask: 1, bid: 1, at: 1, target: { side, price } });
        const pins = () => Object.fromEntries(stored('mooketWatchlist').map((row) => [row.key, row.target]));
        const otherTab = (list) => storageMock.kept.set(`settings:mooketWatchlist_${ME}`, structuredClone(list));

        beforeEach(() => login(ME, { mooketWatchlist: [pin(SWORD, 'ask', 90), pin('/items/milk', 'bid', 5)] }));

        test('a pin it saved stays, one it removed stays gone, and a removal here sticks', async () => {
            otherTab([pin('/items/milk', 'bid', 5), pin('/items/log', 'ask', 3)]);
            lists.setPriceTarget(ME, SCALE, 0, 'ask', 70);
            await settle();
            lists.removePriceTarget(ME, '/items/milk', 0, true);
            await settle();
            expect(pins()).toEqual({
                [`${SCALE}:0`]: { side: 'ask', price: 70 },
                '/items/log:0': { side: 'ask', price: 3 },
            });
        });

        test('a target it set is kept when this one notes the old target as reached', async () => {
            otherTab([pin(SWORD, 'ask', 50), pin('/items/milk', 'bid', 5)]);
            noteWatchedTargetReached(`${SWORD}:0`, { at: 1000, price: { ask: 88, bid: 80 } });
            await settle();
            expect(pins()[`${SWORD}:0`]).toEqual({ side: 'ask', price: 50 });
            expect(stored('mooketWatchlist')[0].life).toMatchObject([{ kind: 'reached' }]);
        });

        test("a target's side and price never come from two tabs", async () => {
            otherTab([pin(SWORD, 'bid', 90), pin('/items/milk', 'bid', 5)]);
            lists.setPriceTarget(ME, SWORD, 0, 'ask', 100);
            await settle();
            expect(pins()[`${SWORD}:0`]).toEqual({ side: 'ask', price: 100 });
        });
    });

    test('is handed to storage at once, not after the panel settings have been written', async () => {
        const setJSON = storageMock.setJSON;
        storageMock.setJSON = () => new Promise(() => {});
        lists.setPriceTarget(ME, SCALE, 0, 'ask', 70);
        await settle();
        storageMock.setJSON = setJSON;
        expect(stored('mooketWatchlist')).toMatchObject([{ key: `${SCALE}:0`, target: { side: 'ask', price: 70 } }]);
    });
});

test('the Watchlist is refused by name while its setting is off', () => {
    game.settings.watchlist = false;
    const off = { ok: false, why: 'the Watchlist is off' };
    expect([lists.watch(ME, SCALE), lists.unwatch(ME, SCALE), lists.read(ME).watchlist]).toEqual([off, off, off]);
    expect(lists.read(ME).savings.ok).toBe(true);
});

describe('the savings route', () => {
    test('pins, answers the route before, and clears, keeping what else the target holds', async () => {
        watchTarget(SWORD, 5);
        cycleTargetNoSell(SWORD, 5);
        const auto = { route: null, ladder: false };
        expect(lists.setSavingsRoute(ME, SWORD, 5, 'mirror')).toEqual({
            ok: true,
            was: auto,
            now: { route: 'mirror', ladder: false },
        });
        expect(lists.setSavingsRoute(ME, SWORD, 5, null, true).was).toEqual({ route: 'mirror', ladder: false });
        await settle();
        const target = { itemHrid: SWORD, enhancementLevel: 5, noSell: false };
        expect(stored('equipmentSavings').targets[`${SWORD}::5`]).toEqual({ ...target, mode: 'ladder' });
        expect(lists.setSavingsRoute(ME, SWORD, 5, null).now).toEqual(auto);
        expect(lists.read(ME).savings.rows).toEqual([target]);
    });

    test('pins the route that enhances a lower copy, and puts it back', () => {
        watchTarget(SWORD, 5);
        expect(lists.setSavingsRoute(ME, SWORD, 5, 'lower').now).toEqual({ route: 'lower', ladder: false });
        expect(lists.setSavingsRoute(ME, SWORD, 5, null).was).toEqual({ route: 'lower', ladder: false });
    });

    test('undoing a route change puts the lock back', () => {
        watchTarget(SWORD, 5);
        setRoutePin(SWORD, 5, 'lower', { owned: true, level: 3 });
        const { was } = lists.setSavingsRoute(ME, SWORD, 5, null);
        expect(was.lock).toMatchObject({ route: 'lower', owned: true, level: 3 });
        expect(lists.setSavingsRoute(ME, SWORD, 5, was.route, was.ladder, was.lock).now).toEqual(was);
        const odd = { ...was.lock, extra: () => {} };
        expect(lists.setSavingsRoute(ME, SWORD, 5, 'lower', false, odd).now.lock).toEqual(was.lock);
        expect(lists.setSavingsRoute(ME, SWORD, 5, 'lower', false, 'x')).toEqual({ ok: false, why: 'no such route' });
        expect(lists.version).toBe(1);
    });

    test('says so when the target is not on the list or the route is none it knows', () => {
        expect(lists.setSavingsRoute(ME, SWORD, 5, 'buy')).toEqual({ ok: false, why: 'not on the list' });
        watchTarget(SWORD, 5);
        setRoutePin(SWORD, 5, 'craft');
        expect(lists.setSavingsRoute(ME, SWORD, 5, 'ladder')).toEqual({ ok: false, why: 'no such route' });
        expect(lists.read(ME).savings.rows[0]).toMatchObject({ route: 'craft', craft: true });
    });
});

describe('a list that is not in hand is never written over', () => {
    const records = {
        watchlist: { entries: [{ hrid: '/items/milk', name: 'Milk', source: null }], zones: {}, chests: {} },
        mooketWatchlist: [{ key: '/items/milk:0', ask: 5, bid: 4, at: 1, target: { side: 'ask', price: 3 } }],
        equipmentSavings: { targets: { [SWORD]: { itemHrid: SWORD, enhancementLevel: 0 } } },
    };
    const every = (id) => [
        lists.watch(id, SCALE),
        lists.unwatch(id, '/items/milk'),
        lists.setPriceTarget(id, SCALE, 0, 'ask', 70000),
        lists.removePriceTarget(id, '/items/milk', 0, true),
        lists.setSavingsRoute(id, SWORD, 0, 'buy'),
    ];
    const refused = Array(5).fill({ ok: false, why: 'not loaded' });
    const untouched = () => {
        for (const [base, value] of Object.entries(records)) expect(stored(base, ME)).toEqual(value);
    };

    test('while the reads are under way, and then it works', async () => {
        let open;
        storageMock.gate = new Promise((resolve) => (open = resolve));
        const loading = login(ME, structuredClone(records));
        await Promise.resolve();
        expect(every(ME)).toEqual(refused);
        expect(lists.read(ME)).toMatchObject({ watchlist: { ok: false }, savings: { ok: false } });
        open();
        storageMock.gate = null;
        await loading;
        untouched();
        expect(every(ME).every((answer) => answer.ok)).toBe(true);
    });

    test('while the same character is read back again', async () => {
        await login(ME, structuredClone(records));
        let open;
        storageMock.gate = new Promise((resolve) => (open = resolve));
        const loading = game.handlers.character_initialized.map((handler) => handler());
        // The Watchlist sets its list aside a turn later; until then the one in hand is still good
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(lists.watch(ME, SCALE)).toEqual({ ok: false, why: 'not loaded' });
        expect(lists.setSavingsRoute(ME, SWORD, 0, 'buy')).toEqual({ ok: false, why: 'not loaded' });
        const pins = pricePanel.loadPrefs();
        expect(lists.setPriceTarget(ME, SCALE, 0, 'ask', 5)).toEqual({ ok: false, why: 'not loaded' });
        expect(lists.removePriceTarget(ME, '/items/milk', 0, true)).toEqual({ ok: false, why: 'not loaded' });
        open();
        await pins;
        storageMock.gate = null;
        await Promise.all(loading);
        await settle();
        untouched();
        expect(lists.watch(ME, SCALE)).toMatchObject({ ok: true, added: true });
    });

    test('when storage could not be read', async () => {
        storageMock.down = true;
        await login(ME, structuredClone(records));
        expect(every(ME)).toEqual(refused);
        storageMock.down = false;
        await settle();
        untouched();
    });

    test('for another character, and during a switch', async () => {
        await login(ME, structuredClone(records));
        for (const id of ['99', undefined, null, 32030]) expect(every(id)).toEqual(refused);
        game.switching = true;
        expect(every(ME)).toEqual(refused);
        game.switching = false;
        // The id has moved on and the lists are still the departed character's
        game.characterId = '99';
        expect(every('99')).toEqual(refused);
        expect(every(ME)).toEqual(refused);
        await settle();
        untouched();
        expect(stored('watchlist', '99')).toBeUndefined();
    });

    test('after the features are torn down', async () => {
        await login(ME, structuredClone(records));
        pricePanel.disable();
        watchlist.cleanup();
        resetEquipmentSavings();
        expect(every(ME)).toEqual(refused);
        await settle();
        untouched();
    });
});
