/**
 * The exclusion list is read once and edited later. An exclusion another tab (or a sync pull) saved in between
 * must survive this tab's edit, and a write that is refused must not lose the edit.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuse: false }));

// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) =>
            world.disk.has(key)
                ? { found: true, value: structuredClone(world.disk.get(key)) }
                : { found: false, value: null },
        parseJSON: (value, _key, fallback) => value ?? fallback,
        setJSON: async (key, value, _store, _immediate, options = {}) => {
            if (world.refuse) return false;
            // An older save's flush answering for this one, whose own fold has not run
            if (world.queued) return true;
            const next = options.fold ? options.fold(structuredClone(world.disk.get(key)), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'main' },
}));

let initExclusions, getExclusions, addExclusion, removeExclusion;

const KEY = 'networth_exclusions_main';
const HOUSES = { type: 'assetType', value: 'houses' };
const FOOD = { type: 'category', value: '/item_categories/food' };
const MILK = { type: 'item', value: '/items/milk' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
    world.refuse = false;
    world.queued = false;
    world.disk = new Map([[KEY, [HOUSES]]]);
    // The module caches the list it read, so each test starts from a fresh copy of it
    vi.resetModules();
    ({ initExclusions, getExclusions, addExclusion, removeExclusion } = await import('./networth-exclusions.js'));
    await initExclusions();
});

describe('an exclusion saved while another tab saves too', () => {
    test("an exclusion the other tab saved after this tab read the list survives this tab's add", async () => {
        world.disk.set(KEY, [HOUSES, FOOD]);

        await addExclusion(MILK.type, MILK.value);
        await settle();

        expect(world.disk.get(KEY)).toEqual([HOUSES, FOOD, MILK]);
        expect(getExclusions()).toEqual([HOUSES, MILK]);
    });

    test("this tab's removal takes out only its own row, and the other tab's addition stays", async () => {
        world.disk.set(KEY, [HOUSES, FOOD]);

        await removeExclusion(HOUSES.type, HOUSES.value);
        await settle();

        expect(world.disk.get(KEY)).toEqual([FOOD]);
    });

    test('an add whose write is refused goes out with the next edit and shrinks nothing', async () => {
        world.refuse = true;
        await addExclusion(MILK.type, MILK.value);
        await settle();
        expect(world.disk.get(KEY)).toEqual([HOUSES]);

        world.refuse = false;
        await addExclusion(FOOD.type, FOOD.value);
        await settle();
        expect(world.disk.get(KEY)).toEqual([HOUSES, MILK, FOOD]);
    });

    test('an add answered for by an older save, then replaced in the queue, goes out with the next edit', async () => {
        world.queued = true;
        await addExclusion(MILK.type, MILK.value);
        await settle();

        world.queued = false;
        await addExclusion(FOOD.type, FOOD.value);
        await settle();
        expect(world.disk.get(KEY)).toEqual([HOUSES, MILK, FOOD]);
    });

    test('a clear the store refused does not bring the cleared rows back with the next edit', async () => {
        const { clearExclusions } = await import('./networth-exclusions.js');
        world.refuse = true;
        await clearExclusions();
        await settle();
        expect(getExclusions()).toEqual([]);
        expect(world.disk.get(KEY)).toEqual([HOUSES]);

        world.refuse = false;
        await addExclusion(MILK.type, MILK.value);
        await settle();
        expect(world.disk.get(KEY)).toEqual([MILK]);
    });
});
