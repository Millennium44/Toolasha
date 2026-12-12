/**
 * @vitest-environment happy-dom
 *
 * Pin toggles owed to the store: a newer toggle to the same action is not cleared by an older write landing, and
 * toggles still owed when the player leaves a character are there when the character returns.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), calls: [], owner: 'char1' }));

// Every write waits for the test to say whether it lands, and runs its fold only then, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key, _store, fallback) =>
            world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback,
        get: async (_key, _store, fallback) => fallback,
        setJSON: (key, value, _store, _immediate, options = {}) =>
            new Promise((resolve) => {
                world.calls.push((lands) => {
                    if (!lands) return resolve(false);
                    world.disk.set(key, structuredClone(options.fold(structuredClone(world.disk.get(key)), value)));
                    resolve(true);
                });
            }),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => world.owner, on: () => {}, off: () => {} },
}));
vi.mock('../../utils/dom.js', () => ({ dismissTooltips: () => {} }));
vi.mock('../../core/config.js', () => ({ default: { onSettingChange: () => () => {} } }));

const { default: sort } = await import('./action-panel-sort.js');

const TREE = '/actions/foraging/tree';

beforeEach(async () => {
    world.disk = new Map();
    world.calls = [];
    world.owner = 'char1';
    sort._owedPins?.clear();
    sort._unsavedPins?.clear();
    sort.onCharacterSwitching();
    await sort.onCharacterInitialized();
});

describe('pins owed to the store', () => {
    test('an older write landing does not clear a newer toggle that has the same value', async () => {
        const first = sort.togglePin(TREE); // pin
        const second = sort.togglePin(TREE); // unpin
        const third = sort.togglePin(TREE); // pin again
        world.calls[0](true);
        world.calls[1](false);
        world.calls[2](false);
        await Promise.all([first, second, third]);

        // Writes two and three were refused; the pin is still owed and goes out with the next toggle
        world.disk.set('pinnedActions_char1', []);
        const fourth = sort.togglePin('/actions/foraging/fish');
        world.calls[3](true);
        await fourth;
        expect(world.disk.get('pinnedActions_char1').sort()).toEqual([TREE, '/actions/foraging/fish'].sort());
    });

    test('a toggle owed when the character is left is applied again when the character returns', async () => {
        const toggled = sort.togglePin(TREE);
        world.calls[0](false);
        await toggled;

        world.owner = 'char2';
        sort.onCharacterSwitching();
        await sort.onCharacterInitialized();
        expect(sort.isPinned(TREE)).toBe(false);

        world.owner = 'char1';
        sort.onCharacterSwitching();
        await sort.onCharacterInitialized();
        expect(sort.isPinned(TREE)).toBe(true);
    });
});
