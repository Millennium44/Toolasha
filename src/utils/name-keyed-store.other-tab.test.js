/**
 * The class override and player color maps are account-wide: an alt's tab may save a choice between this tab's
 * read and this tab's save. A save must land its own choices in what is stored then, never write the map it holds.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuseReads: false, writes: [], gate: null }));

// A store that runs an update's mutate against the disk in the write's own step, as IndexedDB does
vi.mock('../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (world.refuseReads ? fallback : (world.disk.get(key) ?? fallback)),
        set: async (key, value) => {
            world.writes.push({ key, value: structuredClone(value) });
            world.disk.set(key, structuredClone(value));
            return true;
        },
        update: async (key, mutate, _store, options = {}) => {
            if (world.gate) {
                const verdict = await new Promise((resolve) => world.gate.push(resolve));
                if (verdict === 'refuse') return null;
            }
            if (world.refuseReads) return null;
            const next = mutate(structuredClone(world.disk.get(key)), world.disk.has(key));
            if (next === undefined) return { written: false, value: world.disk.get(key) };
            world.writes.push({ key, value: structuredClone(next) });
            world.disk.set(key, structuredClone(next));
            options.onLanded?.();
            return { written: true, value: next };
        },
    },
}));

const { setClassOverride, classOverrideFor, loadClassOverrides, _resetClassOverrides } =
    await import('./class-override.js');
const { setPlayerColor, loadPlayerColors, _resetPlayerColors } = await import('./player-colors.js');

const entry = (value, at = 1) => ({ value, at });

beforeEach(() => {
    world.disk = new Map();
    world.refuseReads = false;
    world.writes = [];
    world.gate = null;
    _resetClassOverrides();
    _resetPlayerColors();
});

describe('class overrides saved while another tab saves too', () => {
    test("an alt tab's choice saved after this tab read the map survives this tab's save", async () => {
        world.disk.set('playerClassOverrides', { abe: entry('tank') });
        await loadClassOverrides();
        // The other tab saves between this tab's read and this tab's save
        world.disk.set('playerClassOverrides', { abe: entry('tank'), bea: entry('healer', 2) });

        await setClassOverride('Cal', 'melee');

        const stored = world.disk.get('playerClassOverrides');
        expect(Object.keys(stored).sort()).toEqual(['abe', 'bea', 'cal']);
        expect(stored.bea.value).toBe('healer');
        expect(classOverrideFor('Cal')).toBe('melee');
    });

    test('a read that cannot be made writes nothing, then the next save carries the choice', async () => {
        world.disk.set('playerClassOverrides', { abe: entry('tank'), bea: entry('healer', 2) });
        world.refuseReads = true;
        await loadClassOverrides();

        await setClassOverride('Cal', 'melee');
        expect(world.writes).toEqual([]);
        // The choice is still in force in this tab
        expect(classOverrideFor('Cal')).toBe('melee');

        world.refuseReads = false;
        await setClassOverride('Dee', 'ranged');
        const stored = world.disk.get('playerClassOverrides');
        expect(Object.keys(stored).sort()).toEqual(['abe', 'bea', 'cal', 'dee']);
    });

    test('a stored value that cannot be parsed is replaced by what this tab holds, not by a shorter map', async () => {
        world.disk.set('playerClassOverrides', '{not json');
        await setClassOverride('Cal', 'melee');
        await setClassOverride('Dee', 'tank');
        expect(Object.keys(world.disk.get('playerClassOverrides')).sort()).toEqual(['cal', 'dee']);
    });

    test('forgetting a name removes it from the stored map and keeps every other tab entry', async () => {
        world.disk.set('playerClassOverrides', { abe: entry('tank'), bea: entry('healer', 2) });
        await loadClassOverrides();
        world.disk.set('playerClassOverrides', { abe: entry('tank'), bea: entry('healer', 2), cal: entry('melee', 3) });

        await setClassOverride('Abe', null);

        expect(Object.keys(world.disk.get('playerClassOverrides')).sort()).toEqual(['bea', 'cal']);
    });
});

describe('player colors saved while another tab saves too', () => {
    test("an alt tab's color saved after this tab read the map survives this tab's save", async () => {
        world.disk.set('playerColors', { abe: entry('#ef5350') });
        await loadPlayerColors();
        world.disk.set('playerColors', { abe: entry('#ef5350'), bea: entry('#42a5f5', 2) });

        await setPlayerColor('Cal', '#ffa726');

        const stored = world.disk.get('playerColors');
        expect(Object.keys(stored).sort()).toEqual(['abe', 'bea', 'cal']);
    });

    test('a read that cannot be made writes nothing over the stored colors', async () => {
        world.disk.set('playerColors', { abe: entry('#ef5350'), bea: entry('#42a5f5', 2) });
        world.refuseReads = true;
        await loadPlayerColors();

        await setPlayerColor('Cal', '#ffa726');

        expect(world.writes).toEqual([]);
        expect(Object.keys(world.disk.get('playerColors')).sort()).toEqual(['abe', 'bea']);
    });
});

describe('a forgotten name owed to the store', () => {
    test('an older forget landing does not clear a newer forget that was refused', async () => {
        world.disk.set('playerClassOverrides', { abe: entry('tank') });
        await loadClassOverrides();
        world.gate = [];
        const settleOne = async (verdict) => {
            await new Promise((resolve) => setTimeout(resolve, 0));
            world.gate.shift()(verdict);
            await new Promise((resolve) => setTimeout(resolve, 0));
        };
        const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
        // Each save has taken its owed edits before the next choice is made
        const calls = [setClassOverride('abe', null)];
        await tick();
        calls.push(setClassOverride('abe', 'healer'));
        await tick();
        calls.push(setClassOverride('abe', null));
        await tick();
        await settleOne('land');
        await settleOne('land');
        await settleOne('refuse');
        await Promise.all(calls);
        expect(world.disk.get('playerClassOverrides').abe.value).toBe('healer');

        // The last forget was refused and is still owed: the next save carries it
        world.gate = null;
        await setClassOverride('bea', 'tank');
        expect(world.disk.get('playerClassOverrides').abe).toBeUndefined();
        expect(world.disk.get('playerClassOverrides').bea.value).toBe('tank');
    });
});
