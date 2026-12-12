/**
 * The custom price map is account-wide, so an alt's tab may save an override between this tab's read and this
 * tab's save. A save must land this tab's own edits in what is stored then, and one that cannot read the stored
 * map must not write a smaller one.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), unreadable: false }));

// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback),
        tryGet: async (key) => {
            if (world.unreadable) return null;
            return world.disk.has(key)
                ? { found: true, value: structuredClone(world.disk.get(key)) }
                : { found: false, value: null };
        },
        parseJSON: (raw, _key, fallback = null) => (raw === null || raw === undefined ? fallback : raw),
        set: async (key, value, _store, _immediate, options = {}) => {
            if (world.unreadable) return false;
            const next = options.fold ? options.fold(structuredClone(world.disk.get(key)), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            return true;
        },
        delete: async (key) => {
            world.disk.delete(key);
            return true;
        },
        getAllKeys: async () => [...world.disk.keys()],
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { scheduleNotify: vi.fn() } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char1', getCurrentCharacterGameMode: () => 'standard' },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const {
    getCustomPrice,
    setCustomPriceOverride,
    removeCustomPriceOverride,
    getCustomPriceOverridesAsync,
    resetCustomPriceOverridesCache,
    flushCustomPriceOverrideWrites,
} = await import('./custom-price-overrides.js');

const KEY = 'Toolasha_customPriceOverrides';
const COW = '/items/cow';
const MILK = '/items/milk';
const EGG = '/items/egg';

beforeEach(() => {
    world.disk = new Map();
    world.unreadable = false;
    resetCustomPriceOverridesCache();
});

describe('custom price overrides saved while another tab saves too', () => {
    test("an override an alt's tab saved after this tab read the map survives this tab's save", async () => {
        world.disk.set(KEY, { [`${COW}:0`]: { sell: 100 } });
        await getCustomPriceOverridesAsync();
        // The other tab saves between this tab's read and this tab's save
        world.disk.set(KEY, { [`${COW}:0`]: { sell: 100 }, [`${MILK}:0`]: { buy: 5, sell: 9 } });

        await setCustomPriceOverride(EGG, 0, 3, null);
        await flushCustomPriceOverrideWrites();

        const stored = world.disk.get(KEY);
        expect(Object.keys(stored).sort()).toEqual([`${COW}:0`, `${EGG}:0`, `${MILK}:0`]);
        expect(stored[`${MILK}:0`]).toEqual({ buy: 5, sell: 9 });
        expect(getCustomPrice(EGG, 0, 'buy')).toBe(3);
    });

    test('an override this tab removed stays removed, and the other tab keeps what it added', async () => {
        world.disk.set(KEY, { [`${COW}:0`]: { sell: 100 }, [`${EGG}:2`]: { sell: 7 } });
        await getCustomPriceOverridesAsync();
        world.disk.set(KEY, {
            [`${COW}:0`]: { sell: 100 },
            [`${EGG}:2`]: { sell: 7 },
            [`${MILK}:0`]: { sell: 9 },
        });

        await removeCustomPriceOverride(COW, 0);
        await flushCustomPriceOverrideWrites();

        expect(Object.keys(world.disk.get(KEY)).sort()).toEqual([`${EGG}:2`, `${MILK}:0`]);
    });

    test('a read that cannot be made writes nothing, and the typed override goes out at the next save', async () => {
        world.disk.set(KEY, { [`${COW}:0`]: { sell: 100 }, [`${MILK}:0`]: { sell: 9 } });
        await getCustomPriceOverridesAsync();

        world.unreadable = true;
        await setCustomPriceOverride(EGG, 0, null, 4);
        await flushCustomPriceOverrideWrites();
        expect(Object.keys(world.disk.get(KEY)).sort()).toEqual([`${COW}:0`, `${MILK}:0`]);
        // Still in force in this tab
        expect(getCustomPrice(EGG, 0, 'sell')).toBe(4);

        world.unreadable = false;
        await setCustomPriceOverride(COW, 1, null, 50);
        await flushCustomPriceOverrideWrites();
        expect(Object.keys(world.disk.get(KEY)).sort()).toEqual([`${COW}:0`, `${COW}:1`, `${EGG}:0`, `${MILK}:0`]);
    });
});
