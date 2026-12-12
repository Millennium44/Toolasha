/**
 * The scroll selections are read once and saved on every toggle. A loadout's selection another tab (or a sync pull)
 * saved since must survive this tab's save of a different one, and a save the store refused goes out with the next.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuse: false }));

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char1', on: () => {} },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key, _store, fallback) =>
            world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback,
        setJSON: async (key, value, _store, _immediate, options = {}) => {
            if (world.refuse) return false;
            const next = options.fold ? options.fold(structuredClone(world.disk.get(key)), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            return true;
        },
    },
}));
vi.mock('./loadout-snapshot.js', () => ({ default: { getSnapshotInfoForSkill: () => null } }));

const scrollSimulator = (await import('./scroll-simulator.js')).default;

const KEY = 'scroll_simulation_char1';
const stored = () => world.disk.get(KEY);

beforeEach(async () => {
    world.disk = new Map();
    world.refuse = false;
    scrollSimulator.scrollsByLoadout = {};
    scrollSimulator.initialized = false;
    scrollSimulator.switchHandler = null;
    scrollSimulator.owner = null;
    scrollSimulator._unsaved = new Map();
});

describe('scroll selections saved while another tab saves too', () => {
    test("a loadout another tab saved after this tab read the map survives this tab's save", async () => {
        world.disk.set(KEY, { __default__: ['a'] });
        await scrollSimulator.initialize();
        // The other tab saves between this tab's read and this tab's save
        world.disk.set(KEY, { __default__: ['a'], Fishing: ['rod'] });

        await scrollSimulator.saveScrollsForLoadout('Combat', ['sword']);

        expect(stored()).toEqual({ __default__: ['a'], Fishing: ['rod'], Combat: ['sword'] });
    });

    test("this tab's own selection for a loadout wins over the stored one, including an emptied one", async () => {
        world.disk.set(KEY, { Fishing: ['rod'], Combat: ['sword'] });
        await scrollSimulator.initialize();
        world.disk.set(KEY, { Fishing: ['rod', 'net'], Combat: ['sword'], Brewing: ['tea'] });

        await scrollSimulator.saveScrollsForLoadout('Fishing', []);

        expect(stored()).toEqual({ Fishing: [], Combat: ['sword'], Brewing: ['tea'] });
    });

    test('a save the store refused goes out with the next one', async () => {
        world.disk.set(KEY, { __default__: ['a'] });
        await scrollSimulator.initialize();
        world.refuse = true;
        await scrollSimulator.saveScrollsForLoadout('Fishing', ['rod']);
        expect(stored()).toEqual({ __default__: ['a'] });

        world.refuse = false;
        await scrollSimulator.saveScrollsForLoadout('Combat', ['sword']);
        expect(stored()).toEqual({ __default__: ['a'], Fishing: ['rod'], Combat: ['sword'] });
    });

    test('a map that was empty at read time does not erase the loadouts another tab stored', async () => {
        await scrollSimulator.initialize();
        world.disk.set(KEY, { Fishing: ['rod'], Combat: ['sword'] });

        await scrollSimulator.saveScrollsForLoadout('Brewing', ['tea']);

        expect(stored()).toEqual({ Fishing: ['rod'], Combat: ['sword'], Brewing: ['tea'] });
    });
});
