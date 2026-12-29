/** @vitest-environment happy-dom */
/**
 * The dot on inventory items where transmuting beats selling. The figure is a fixture here (the helper has its
 * own tests); what is under test is which tiles get a dot and when it is redrawn.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const world = vi.hoisted(() => ({
    settings: {},
    gains: {},
    perUnit: {},
    inventory: [],
    actionOf: {},
    actions: {},
    calls: 0,
    providers: new Map(),
    anySettingListeners: new Set(),
    loadedListeners: new Set(),
    setup: 'gear-a',
    dmListeners: new Map(),
    bounded: [],
    priceListeners: new Set(),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        onAnySettingChange: (cb) => {
            world.anySettingListeners.add(cb);
            return () => world.anySettingListeners.delete(cb);
        },
        onSettingsLoaded: (cb) => {
            world.loadedListeners.add(cb);
            return () => world.loadedListeners.delete(cb);
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: { '/items/gem': {}, '/items/rock': {} } }),
        getInventory: () => world.inventory,
        on: (event, cb) => {
            if (!world.dmListeners.has(event)) world.dmListeners.set(event, new Set());
            world.dmListeners.get(event).add(cb);
        },
        off: (event, cb) => world.dmListeners.get(event)?.delete(cb),
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: (cb) => world.priceListeners.add(cb),
        off: (cb) => world.priceListeners.delete(cb),
    },
}));
vi.mock('./inventory-badge-manager.js', () => ({
    default: {
        registerProvider: (name, fn) => world.providers.set(name, fn),
        unregisterProvider: (name) => world.providers.delete(name),
    },
}));
vi.mock('../market/alchemy-instead-of-buying.js', () => ({
    sourceSupply: () => null,
    GOLD_RATE_SETTING: 'actionPanel_craftingPlanGoldPerHour',
    itemAlchemyActions: (hrid) => world.actions[hrid] ?? ['transmute'],
    alchemySetupSignature: () => world.setup,
    pricingSignature: () => 'pricing',
}));
vi.mock('../market/alchemy-hour-bound.js', () => ({
    measureItem: async (hrid) => {
        world.measured?.push(hrid);
        return true;
    },
    VOLUME_DWELL_MS: 250,
    beatsSellingHourText: (hrid) => {
        world.bounded.push(hrid);
        return `bounded ${hrid}`;
    },
    boundCraftRouteHour: (_hrid, _route, gainPerHour) => ({ perHour: gainPerHour, label: '' }),
}));
vi.mock('../market/transmute-beats-selling.js', () => ({
    alchemyBeatsSelling: (hrid) => {
        world.calls += 1;
        return world.gains[hrid]
            ? {
                  gainPerHour: world.gains[hrid],
                  gainPerUnit: world.perUnit[hrid] ?? 0,
                  actionType: world.actionOf[hrid] ?? 'transmute',
              }
            : null;
    },
    alchemyBeatsSellingText: (gain, action) =>
        `${action === 'coinify' ? 'Coinifying' : 'Transmuting'} beats selling: +${gain}/hr over your gold rate`,
    heldCopiesGainText: (perUnit, held) =>
        held > 0 && perUnit > 0 ? `Your ${held}: +${perUnit * held} over selling them` : '',
}));

const dots = (await import('./transmute-dots.js')).default;

/** The game's tile: a container holding an icon whose `use` names the item, and an enhancement level when above +0 */
const tile = (slug, level = '') => {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__x';
    el.innerHTML =
        `<svg><use href="/sprite.svg#${slug}"></use></svg>` +
        (level ? `<div class="Item_enhancementLevel__y">${level}</div>` : '');
    return el;
};
const grid = (...tiles) => {
    document.body.textContent = '';
    const inv = document.createElement('div');
    inv.className = 'Inventory_items__z';
    tiles.forEach((t) => inv.appendChild(t));
    document.body.appendChild(inv);
    return inv;
};
const dotOf = (el) => el.querySelector('.toolasha-transmute-dot');
const provide = (el) => world.providers.get('transmute-dots')(el);

beforeEach(() => {
    vi.useFakeTimers();
    world.settings = { inventory_transmuteDots: true };
    world.gains = {};
    world.perUnit = {};
    world.inventory = [];
    world.actionOf = {};
    world.actions = {};
    world.calls = 0;
    world.bounded = [];
    world.providers.clear();
    world.anySettingListeners.clear();
    world.loadedListeners.clear();
    world.dmListeners.clear();
    world.setup = 'gear-a';
    world.priceListeners.clear();
});

afterEach(() => {
    dots.cleanup();
    vi.useRealTimers();
});

describe('which tiles get a dot', () => {
    test('a +0 item whose transmute wins is dotted, with the hover line', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        const b = tile('rock');
        grid(a, b);
        dots.initialize();
        vi.advanceTimersByTime(500);

        expect(dotOf(a)).not.toBeNull();
        expect(dotOf(a).title).toBe('Transmuting beats selling: +2K/hr over your gold rate');
        expect(dotOf(b)).toBeNull();
    });

    test('a hover resting on a dot looks that one item up and reads again; a passing one does not', async () => {
        world.gains['/items/gem'] = '2K';
        world.measured = [];
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        dotOf(a).dispatchEvent(new Event('pointerenter'));
        dotOf(a).dispatchEvent(new Event('pointerleave'));
        await vi.advanceTimersByTimeAsync(300);
        expect(world.measured).toEqual([]);
        dotOf(a).dispatchEvent(new Event('pointerenter'));
        await vi.advanceTimersByTimeAsync(300);
        expect(world.measured).toEqual(['/items/gem']);
        expect(world.bounded).toHaveLength(3);
        world.measured = undefined;
    });

    test('drawing the inventory holds nothing to supply; only a hover does', () => {
        world.gains['/items/gem'] = '2K';
        const tiles = [tile('gem'), tile('gem'), tile('rock')];
        grid(...tiles);
        dots.initialize();
        vi.advanceTimersByTime(500);
        tiles.forEach(provide);
        expect(world.bounded).toEqual([]);
        dotOf(tiles[0]).dispatchEvent(new Event('pointerenter'));
        expect(world.bounded).toEqual(['/items/gem']);
        expect(dotOf(tiles[0]).title).toBe('bounded /items/gem');
    });

    test('an enhanced copy is never dotted', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem', '+3');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a)).toBeNull();
    });

    test('no figure (no gold rate, partial, selling wins) means no dot', () => {
        // The helper returns null for each of those; the dot only draws what it is handed
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a)).toBeNull();
    });

    test('an item with no alchemy action is not asked about at all', () => {
        world.gains['/items/gem'] = '2K';
        world.actions['/items/gem'] = [];
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a)).toBeNull();
        expect(world.calls).toBe(0);
    });

    test('the hover adds what the held +0 copies earn over selling them, counting only bag +0 copies', () => {
        world.gains['/items/gem'] = '31M';
        world.perUnit['/items/gem'] = 32_000;
        world.actionOf['/items/gem'] = 'coinify';
        world.inventory = [
            { itemHrid: '/items/gem', itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0, count: 5 },
            { itemHrid: '/items/gem', itemLocationHrid: '/item_locations/inventory', count: 3 },
            { itemHrid: '/items/gem', itemLocationHrid: '/item_locations/inventory', enhancementLevel: 2, count: 4 },
            { itemHrid: '/items/gem', itemLocationHrid: '/item_locations/neck', enhancementLevel: 0, count: 1 },
            { itemHrid: '/items/rock', itemLocationHrid: '/item_locations/inventory', enhancementLevel: 0, count: 9 },
        ];
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a).title).toBe(
            'Coinifying beats selling: +31M/hr over your gold rate\nYour 8: +256000 over selling them'
        );
    });

    test('no held line when the helper has none to say', () => {
        world.gains['/items/gem'] = '2K';
        world.perUnit['/items/gem'] = 0;
        world.inventory = [{ itemHrid: '/items/gem', itemLocationHrid: '/item_locations/inventory', count: 5 }];
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a).title).toBe('Transmuting beats selling: +2K/hr over your gold rate');
    });

    test('an item whose coinify wins is dotted, and the hover names coinify', () => {
        world.gains['/items/gem'] = '31M';
        world.actionOf['/items/gem'] = 'coinify';
        world.actions['/items/gem'] = ['coinify'];
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a)).not.toBeNull();
        expect(dotOf(a).title).toBe('Coinifying beats selling: +31M/hr over your gold rate');
    });

    test('the setting off draws nothing and registers nothing', () => {
        world.settings.inventory_transmuteDots = false;
        world.gains['/items/gem'] = '2K';
        grid(tile('gem'));
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(document.querySelector('.toolasha-transmute-dot')).toBeNull();
        expect(world.providers.size).toBe(0);
    });
});

describe('redraws', () => {
    test('a price change moves the dot with the figure, and takes it away when selling wins again', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a).title).toContain('+2K/hr');

        world.gains['/items/gem'] = '9K';
        world.priceListeners.forEach((cb) => cb());
        vi.advanceTimersByTime(500);
        expect(dotOf(a).title).toContain('+9K/hr');
        expect(document.querySelectorAll('.toolasha-transmute-dot')).toHaveLength(1);

        delete world.gains['/items/gem'];
        world.priceListeners.forEach((cb) => cb());
        vi.advanceTimersByTime(500);
        expect(dotOf(a)).toBeNull();
    });

    test('repainting a tile that already has its dot reads no computed style', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        const read = vi.spyOn(window, 'getComputedStyle');

        world.gains['/items/gem'] = '9K';
        world.priceListeners.forEach((cb) => cb());
        vi.advanceTimersByTime(500);

        expect(dotOf(a).title).toContain('+9K/hr');
        expect(read).not.toHaveBeenCalled();
        read.mockRestore();
    });

    test('a burst of price changes shares one sweep, and an unchanged grid is worked out once per item', () => {
        world.gains['/items/gem'] = '2K';
        grid(tile('gem'), tile('gem'));
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(world.calls).toBe(1);

        for (let i = 0; i < 20; i += 1) world.priceListeners.forEach((cb) => cb());
        vi.advanceTimersByTime(500);
        expect(world.calls).toBe(2);
    });

    test('a tile React rebuilt is drawn by the provider from the memo, without working the figure out again', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        const inv = grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        const before = world.calls;

        const rebuilt = tile('gem');
        inv.replaceChildren(rebuilt);
        provide(rebuilt);
        expect(dotOf(rebuilt)).not.toBeNull();
        expect(world.calls).toBe(before);
    });

    test('a whole-map settings reload (sync pull) that moves the figure redraws the dots', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a).title).toContain('+2K/hr');

        // The pulled gold rate makes selling win; loadSettings fires no per-key change
        delete world.gains['/items/gem'];
        world.loadedListeners.forEach((cb) => cb());
        vi.advanceTimersByTime(500);
        expect(dotOf(a)).toBeNull();
    });

    test('a change of alchemy setup (new drinks) works every figure out again', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        expect(dotOf(a).title).toContain('+2K/hr');

        // The player swaps drinks; selling now wins with the new setup
        delete world.gains['/items/gem'];
        world.setup = 'gear-b';
        world.dmListeners.get('consumables_updated').forEach((cb) => cb());
        vi.advanceTimersByTime(500);
        expect(dotOf(a)).toBeNull();
    });

    test('switching the setting off removes the dots at once', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        world.settings.inventory_transmuteDots = false;
        world.anySettingListeners.forEach((cb) => cb());
        expect(dotOf(a)).toBeNull();
    });

    test('cleanup removes the dots, the provider and the listeners', () => {
        world.gains['/items/gem'] = '2K';
        const a = tile('gem');
        grid(a);
        dots.initialize();
        vi.advanceTimersByTime(500);
        dots.cleanup();
        expect(dotOf(a)).toBeNull();
        expect(world.providers.size).toBe(0);
        expect(world.priceListeners.size).toBe(0);
        expect(world.anySettingListeners.size).toBe(0);
        expect(world.loadedListeners.size).toBe(0);
    });
});
