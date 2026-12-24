/**
 * @vitest-environment happy-dom
 *
 * The flags, favorites and counts are read when the feature starts and saved on every tick or star. A star another tab
 * (or a sync pull) saved since must survive this tab's save, one this tab took off must stay off, and a save the store
 * refused goes out with the next one.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: {}, refuse: false, unreadable: false }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_k, d) => d, onSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'market123',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../../utils/efficiency.js', () => ({ gourmetBonusFor: () => 0, getActionEfficiencyContext: () => ({}) }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'market123',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, _name, fallback = null) => world.disk[key] ?? fallback,
        getMany: async (keys) => new Map(keys.map((key) => [key, world.disk[key] ?? null])),
        tryGetMany: async (keys) => {
            if (world.unreadable) return null;
            return new Map(
                keys.map((key) => {
                    const value = world.disk[key] ?? null;
                    return [key, { found: value != null, value: structuredClone(value) }];
                })
            );
        },
        tryGet: async (key) => {
            if (world.unreadable) return null;
            const held = world.disk[key];
            return held == null ? { found: false, value: null } : { found: true, value: structuredClone(held) };
        },
        parseJSON: (raw, _key, fallback = null) => (raw === null || raw === undefined ? fallback : raw),
        set: async (key, value, _name, _immediate, { fold } = {}) => {
            if (world.refuse) return false;
            world.disk[key] = structuredClone(fold ? fold(structuredClone(world.disk[key]), value) : value);
            return true;
        },
        delete: async (key) => {
            delete world.disk[key];
            return true;
        },
        getJSON: async (key, _name, fallback = null) => world.disk[key] ?? fallback,
        setJSON: async (key, value) => {
            world.disk[key] = value;
            return true;
        },
        getAllKeys: async () => Object.keys(world.disk),
    },
}));

const { default: filters } = await import('./collection-filters.js');

const MILK = '/items/milk';
const EGG = '/items/egg';
const CHEESE = '/items/cheese';

beforeEach(async () => {
    world.disk = {};
    world.refuse = false;
    world.unreadable = false;
    filters._filtersEnabled = true;
    filters._favoritesEnabled = true;
    filters._renamedFor = null;
    filters._loadedFor = null;
    filters.favorites = {};
    filters.collections = {};
    await filters._load();
    world.disk = {};
});

describe('collection state saved while another tab saves too', () => {
    test("a star another tab saved after this tab started survives this tab's star", async () => {
        world.disk.favorites_market123 = { [MILK]: true };
        await filters._load();
        // The other tab saves between this tab's read and this tab's save
        world.disk.favorites_market123 = { [MILK]: true, [EGG]: true };

        filters.favorites[CHEESE] = true;
        await filters._saveFavorites();

        expect(world.disk.favorites_market123).toEqual({ [MILK]: true, [EGG]: true, [CHEESE]: true });
    });

    test("a star this tab took off stays off, and the other tab's star stays", async () => {
        world.disk.favorites_market123 = { [MILK]: true };
        await filters._load();
        world.disk.favorites_market123 = { [MILK]: true, [EGG]: true };

        delete filters.favorites[MILK];
        await filters._saveFavorites();

        expect(world.disk.favorites_market123).toEqual({ [EGG]: true });
    });

    test('a save the store refused goes out with the next one', async () => {
        world.disk.favorites_market123 = { [MILK]: true };
        await filters._load();
        world.refuse = true;
        filters.favorites[EGG] = true;
        expect(await filters._saveFavorites()).toBe(false);
        expect(world.disk.favorites_market123).toEqual({ [MILK]: true });

        world.refuse = false;
        filters.favorites[CHEESE] = true;
        expect(await filters._saveFavorites()).toBe(true);
        expect(world.disk.favorites_market123).toEqual({ [MILK]: true, [EGG]: true, [CHEESE]: true });
    });

    test("a count another tab scanned survives this tab's save of different ones", async () => {
        world.disk.collections_market123 = { [MILK]: 12 };
        await filters._load();
        world.disk.collections_market123 = { [MILK]: 12, [EGG]: 3 };

        filters.collections[CHEESE] = 7;
        await filters._saveCollections();

        expect(world.disk.collections_market123).toEqual({ [MILK]: 12, [EGG]: 3, [CHEESE]: 7 });
    });
});
