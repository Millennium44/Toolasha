/** @vitest-environment happy-dom */
/**
 * The hidden items are read when the panel starts and saved on every hide. A hide another tab (or a sync pull) saved
 * since must survive this tab's hide, an item this tab brought back stays back, a read that failed must never be
 * saved over the stored hides, and a write the store refused goes out with the next hide.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuse: false, unreadable: false }));

// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            if (world.unreadable) throw new Error('read failed');
            return world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback;
        },
        tryGet: async (key) => {
            if (world.unreadable) return null;
            return world.disk.has(key)
                ? { found: true, value: structuredClone(world.disk.get(key)) }
                : { found: false, value: null };
        },
        set: async (key, value, _store, _immediate, options = {}) => {
            if (world.refuse) return false;
            const next = options.fold ? options.fold(structuredClone(world.disk.get(key)), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            return true;
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => () => {}, Z_FLOATING_PANEL: 10000 },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getMarketListings: () => [],
        characterData: {},
        getCurrentCharacterId: () => 'c1',
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { CACHE_DURATION: 900000, on: () => {}, off: () => {} } }));
vi.mock('../notifications/market-undercut-alerts.js', () => ({
    default: {
        sideObservation: () => null,
        mooketObservations: new Map(),
        distinctActiveItems: () => [],
        mooketRefreshInFlight: false,
        refreshMooketObservations: async () => {},
    },
}));

const { default: overbidPanel, hiddenKey } = await import('./overbid-panel.js');

const KEY = 'overbidPanel_hidden_c1';
const row = (itemHrid) => ({ itemHrid, enhancementLevel: 0, isSell: true });
const MILK = hiddenKey(row('/items/milk'));
const EGG = hiddenKey(row('/items/egg'));
const CHEESE = hiddenKey(row('/items/cheese'));
const stored = () => world.disk.get(KEY);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
    world.disk = new Map();
    world.refuse = false;
    world.unreadable = false;
    overbidPanel.disable();
    overbidPanel.hiddenUnsaved = new Map();
});

describe('hidden items saved while another tab saves too', () => {
    it("a hide another tab saved after this tab read the set survives this tab's hide", async () => {
        world.disk.set(KEY, [MILK]);
        await overbidPanel.loadHidden();
        // The other tab hides an item between this tab's read and this tab's save
        world.disk.set(KEY, [MILK, EGG]);

        overbidPanel.setHidden(row('/items/cheese'), true);
        await settle();

        expect(stored()).toEqual([MILK, EGG, CHEESE]);
    });

    it("an item this tab brought back stays back, and the other tab's hide stays", async () => {
        world.disk.set(KEY, [MILK]);
        await overbidPanel.loadHidden();
        world.disk.set(KEY, [MILK, EGG]);

        overbidPanel.setHidden(row('/items/milk'), false);
        await settle();

        expect(stored()).toEqual([EGG]);
    });

    it('a read that failed is not saved over the stored hides', async () => {
        world.disk.set(KEY, [MILK, EGG]);
        world.unreadable = true;
        await overbidPanel.loadHidden();
        world.unreadable = false;

        overbidPanel.setHidden(row('/items/cheese'), true);
        await settle();

        expect(stored()).toEqual([MILK, EGG, CHEESE]);
    });

    it('a write the store refused goes out with the next hide', async () => {
        world.disk.set(KEY, [MILK]);
        await overbidPanel.loadHidden();
        world.refuse = true;
        overbidPanel.setHidden(row('/items/egg'), true);
        await settle();
        expect(stored()).toEqual([MILK]);

        world.refuse = false;
        overbidPanel.setHidden(row('/items/cheese'), true);
        await settle();
        expect(stored()).toEqual([MILK, EGG, CHEESE]);
    });

    it('re-hiding an item moves it to the newest end, which the cap evicts last', async () => {
        world.disk.set(KEY, [MILK, EGG]);
        await overbidPanel.loadHidden();

        overbidPanel.setHidden(row('/items/milk'), true);
        await settle();

        expect(stored()).toEqual([EGG, MILK]);
    });

    it('a hide whose write was refused is still hidden when the set is read back for the character', async () => {
        world.disk.set(KEY, [MILK]);
        await overbidPanel.loadHidden();
        world.refuse = true;
        overbidPanel.setHidden(row('/items/egg'), true);
        await settle();

        // Another character was shown and this one comes back: the set is read from disk again
        overbidPanel.hiddenOwner = 'other';
        overbidPanel.hidden = new Set();
        await overbidPanel.loadHidden();

        expect([...overbidPanel.hidden]).toEqual([MILK, EGG]);
    });

    it('a hide whose write was refused is still hidden after disable() and initialize()', async () => {
        await overbidPanel.initialize();
        world.refuse = true;
        overbidPanel.setHidden(row('/items/egg'), true);
        await settle();

        overbidPanel.disable();
        await overbidPanel.initialize();

        expect([...overbidPanel.hidden]).toEqual([EGG]);
        world.refuse = false;
        overbidPanel.setHidden(row('/items/cheese'), true);
        await settle();
        expect(stored()).toEqual([EGG, CHEESE]);
    });
});
