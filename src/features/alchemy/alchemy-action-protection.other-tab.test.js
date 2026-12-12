/**
 * @vitest-environment happy-dom
 *
 * The protected categories are read once and ticked later. A category another tab (or a sync pull) ticked in
 * between must still be protected after this tab's tick: it is what stands between a click and a decomposed item.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuse: false, gate: null }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: () => 0 } }));
// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            if (world.unreadable) return null;
            return world.disk.has(key)
                ? { found: true, value: structuredClone(world.disk.get(key)) }
                : { found: false, value: null };
        },
        parseJSON: (raw) => raw,
        setJSON: async (key, value, _store, _immediate, options = {}) => {
            if (world.gate) {
                const verdict = await new Promise((resolve) => world.gate.push(resolve));
                if (verdict === 'refuse') return false;
            }
            if (world.refuse) return false;
            // An older save's flush answering for this one, whose own fold has not run
            if (world.queued) return true;
            const next = options.fold ? options.fold(structuredClone(world.disk.get(key)), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            return true;
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'character',
        getItemDetails: () => null,
        getInventory: () => [],
        getCurrentActions: () => [],
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cheese_sword': {
                    categoryHrid: '/item_categories/equipment',
                    alchemyDetail: { decomposeItems: [{}] },
                },
                '/items/milk': { categoryHrid: '/item_categories/resource', alchemyDetail: { decomposeItems: [{}] } },
                '/items/donut': { categoryHrid: '/item_categories/food', alchemyDetail: { decomposeItems: [{}] } },
            },
            itemCategoryDetailMap: {},
        }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../actions/action-panel-sort.js', () => ({
    default: { isPinned: () => false, togglePin: async () => {} },
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_char1`,
    readScoped: async () => ({}),
    writeScoped: async () => {},
}));

const { alchemyActionProtection: protection } = await import('./alchemy-action-protection.js');

const KEY_PREFIX = 'alchemyProtectedCategories_';
const EQUIPMENT = '/item_categories/equipment';
const RESOURCE = '/item_categories/resource';
const FOOD = '/item_categories/food';
const diskList = () => {
    const key = [...world.disk.keys()].find((k) => k.startsWith(KEY_PREFIX));
    return world.disk.get(key);
};
const box = (category) =>
    document.querySelector(
        `#mwi-alchemy-protection-popup input[data-alchemy-type="decompose"][data-category-hrid="${category}"]`
    );
const press = async (category, checked) => {
    box(category).checked = checked;
    box(category).dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
    protection._owedTicks.clear();
    protection.disable();
    world.refuse = false;
    world.queued = false;
    world.unreadable = false;
    world.gate = null;
    world.disk = new Map();
});
afterEach(() => {
    protection.disable();
    document.body.innerHTML = '';
});

async function openWith(stored) {
    // The key is `<prefix>_<owner>`; the owner is whatever `currentOwner()` answers, so seed after one read
    await protection.initialize();
    const key = [...world.disk.keys()].find((k) => k.startsWith(KEY_PREFIX));
    world.disk.set(key, stored);
    protection.disable();
    await protection.initialize();
    await protection.openConfigPopup();
}

describe('a list that could not be read at start', () => {
    test('a refused untick is not shown ticked again when the list is read back', async () => {
        await openWith({ coinify: [], decompose: [EQUIPMENT, FOOD], transmute: [], unrefine: [] });
        world.refuse = true;
        await press(EQUIPMENT, false);
        protection.disable();
        document.body.innerHTML = '';

        world.refuse = false;
        world.unreadable = true;
        await protection.initialize();
        await protection.openConfigPopup();
        world.unreadable = false;
        await press(RESOURCE, true);

        expect(box(EQUIPMENT).checked).toBe(false);
        expect(protection.protectedMap.get('decompose').has(EQUIPMENT)).toBe(false);
        expect(diskList().decompose.sort()).toEqual([FOOD, RESOURCE].sort());
    });
});

describe('a protected category ticked while another tab ticks too', () => {
    test("a category the other tab ticked after this tab read the list stays ticked after this tab's tick", async () => {
        await openWith({ coinify: [], decompose: [EQUIPMENT], transmute: [], unrefine: [] });
        // The other tab ticks Food for Transmute between this tab's read and this tab's tick
        world.disk.set([...world.disk.keys()][0], {
            coinify: [],
            decompose: [EQUIPMENT],
            transmute: ['/item_categories/drink'],
            unrefine: [],
        });

        await press(RESOURCE, true);

        expect(diskList().transmute).toEqual(['/item_categories/drink']);
        expect([...diskList().decompose].sort()).toEqual([EQUIPMENT, RESOURCE]);
    });

    test("this tab's untick removes only its own category from the stored list", async () => {
        await openWith({ coinify: [], decompose: [EQUIPMENT], transmute: [], unrefine: [] });
        world.disk.set([...world.disk.keys()][0], {
            coinify: [],
            decompose: [EQUIPMENT, FOOD],
            transmute: [],
            unrefine: [],
        });

        await press(EQUIPMENT, false);

        expect(diskList().decompose).toEqual([FOOD]);
    });

    test('a tick whose write is refused goes out with the next one, and shrinks nothing', async () => {
        await openWith({ coinify: [], decompose: [EQUIPMENT], transmute: [], unrefine: [] });

        world.refuse = true;
        await press(RESOURCE, true);
        expect(diskList().decompose).toEqual([EQUIPMENT]);

        world.refuse = false;
        await press(FOOD, true);
        expect([...diskList().decompose].sort()).toEqual([EQUIPMENT, FOOD, RESOURCE]);
    });

    test('a tick answered for by an older save, then replaced in the queue, goes out with the next one', async () => {
        await openWith({ coinify: [], decompose: [EQUIPMENT], transmute: [], unrefine: [] });

        world.queued = true;
        await press(RESOURCE, true);
        world.queued = false;
        await press(FOOD, true);

        expect([...diskList().decompose].sort()).toEqual([EQUIPMENT, FOOD, RESOURCE]);
    });

    test('an older write landing does not clear a newer tick that has the same value', async () => {
        await openWith({ coinify: [], decompose: [EQUIPMENT], transmute: [], unrefine: [] });
        world.gate = [];
        const toggle = (checked) => {
            box(RESOURCE).checked = checked;
            box(RESOURCE).dispatchEvent(new Event('change'));
        };
        const settleOne = async (verdict) => {
            await new Promise((resolve) => setTimeout(resolve, 0));
            world.gate.shift()(verdict);
            await new Promise((resolve) => setTimeout(resolve, 0));
        };
        toggle(true);
        toggle(false);
        toggle(true);
        await settleOne('land');
        await settleOne('land');
        await settleOne('refuse');
        expect(diskList().decompose).toEqual([EQUIPMENT]);

        // The last tick was refused, and its value is the one the first write carried: it is still owed
        world.gate = null;
        await press(FOOD, true);
        expect([...diskList().decompose].sort()).toEqual([EQUIPMENT, FOOD, RESOURCE]);
    });
});
