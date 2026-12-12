/**
 * @vitest-environment happy-dom
 *
 * Pins are read once and toggled later. A pin another tab (or a sync pull) saved in between must survive this
 * tab's toggle, and a list that could not be read at load must not be replaced by a list of one.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), unreadableRead: false, refuse: false }));

// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        // `getJSON` folds a read the database could not make into the same default an absent key gives
        getJSON: async (key, _store, fallback) =>
            !world.unreadableRead && world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback,
        get: async (key, _store, fallback) => (world.disk.has(key) ? world.disk.get(key) : fallback),
        setJSON: async (key, value, _store, _immediate, options = {}) => {
            if (world.refuse) return false;
            const next = options.fold ? options.fold(structuredClone(world.disk.get(key)), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            options.onLanded?.();
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char1', on: () => {}, off: () => {} },
}));
vi.mock('../../utils/dom.js', () => ({ dismissTooltips: () => {} }));
vi.mock('../../core/config.js', () => ({ default: { onSettingChange: () => () => {} } }));

const { default: sort } = await import('./action-panel-sort.js');

const KEY = 'pinnedActions_char1';
const COW = '/actions/milking/cow';
const TREE = '/actions/foraging/tree';
const FISH = '/actions/foraging/fish';

beforeEach(async () => {
    world.disk = new Map([[KEY, [COW]]]);
    world.unreadableRead = false;
    world.refuse = false;
    sort.onCharacterSwitching();
    await sort.onCharacterInitialized();
});

describe('a pin toggled while another tab toggles too', () => {
    test("a pin the other tab saved after this tab read the list survives this tab's pin", async () => {
        world.disk.set(KEY, [COW, FISH]);

        await sort.togglePin(TREE);

        expect(world.disk.get(KEY).sort()).toEqual([COW, FISH, TREE].sort());
        expect(sort.isPinned(TREE)).toBe(true);
    });

    test("an unpin removes only this tab's own pin, and the other tab's pin stays", async () => {
        world.disk.set(KEY, [COW, FISH]);

        await sort.togglePin(COW);

        expect(world.disk.get(KEY)).toEqual([FISH]);
    });

    test('a list that could not be read at load is not replaced by the one pin pressed after it', async () => {
        world.unreadableRead = true;
        sort.onCharacterSwitching();
        await sort.onCharacterInitialized();
        expect(sort.isPinned(COW)).toBe(false);

        await sort.togglePin(TREE);

        expect(world.disk.get(KEY).sort()).toEqual([COW, TREE].sort());
    });

    test('a pin whose write is refused goes out with the next toggle', async () => {
        world.refuse = true;
        await sort.togglePin(TREE);
        expect(world.disk.get(KEY)).toEqual([COW]);

        world.refuse = false;
        await sort.togglePin(FISH);
        expect(world.disk.get(KEY).sort()).toEqual([COW, FISH, TREE].sort());
    });
});
