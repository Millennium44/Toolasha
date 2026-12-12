/**
 * The calculator's settings are read when it opens and saved on every change. A cost override or a switch another
 * tab saved since must survive this tab's save, a choice this tab took back must stay taken back, and a mode must
 * never be paired with the old switch another tab derived from a different mode.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuse: false, characterId: 'char1' }));

// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback),
        tryGet: async (key) => {
            if (world.refuse) return null;
            return world.disk.has(key)
                ? { found: true, value: structuredClone(world.disk.get(key)) }
                : { found: false, value: null };
        },
        parseJSON: (raw, _key, fallback = null) => (raw === null || raw === undefined ? fallback : raw),
        set: async (key, value, _store, _immediate, options = {}) => {
            if (world.refuse) return false;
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
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getSkills: () => [],
        getEquipment: () => new Map(),
        getInventory: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { PhiloCalculator } = await import('./philo-calculator.js');

const KEY = 'philoCalculatorSettings_char1';
const WIDGET = '/items/test_widget';
const SHARD = '/items/test_shard';
const stored = () => world.disk.get(KEY);

beforeEach(() => {
    world.disk = new Map();
    world.refuse = false;
    world.characterId = 'char1';
});

/** A calculator that has read what is stored, as an open modal has */
async function openTab() {
    const tab = new PhiloCalculator();
    await tab.loadSettings();
    return tab;
}

describe('calculator settings saved while another tab saves too', () => {
    test("a cost override another tab saved after this tab opened survives this tab's save", async () => {
        world.disk.set(KEY, { itemCostOverrides: { [WIDGET]: 900 }, ownInputs: false });
        const mine = await openTab();
        // The other tab saves between this tab's read and this tab's save
        world.disk.set(KEY, { itemCostOverrides: { [WIDGET]: 900, [SHARD]: 50 }, ownInputs: false });

        mine.ownInputs = true;
        await mine.saveSettings();

        expect(stored().itemCostOverrides).toEqual({ [WIDGET]: 900, [SHARD]: 50 });
        expect(stored().ownInputs).toBe(true);
    });

    test("an override this tab cleared stays cleared, and the other tab's addition stays", async () => {
        world.disk.set(KEY, { itemCostOverrides: { [WIDGET]: 900 } });
        const mine = await openTab();
        world.disk.set(KEY, { itemCostOverrides: { [WIDGET]: 900, [SHARD]: 50 } });

        mine.itemCostOverrides = {};
        await mine.saveSettings();

        expect(stored().itemCostOverrides).toEqual({ [SHARD]: 50 });
    });

    test('a mode is never paired with the old switch the other tab derived from a different mode', async () => {
        world.disk.set(KEY, { catalystMode: 'auto', useCatalyst: true, teaMode: 'auto', useCatalyticTea: false });
        const mine = await openTab();
        // The other tab picks None, which derives the switch off
        world.disk.set(KEY, { catalystMode: 'none', useCatalyst: false, teaMode: 'auto', useCatalyticTea: false });

        // Prime derives the same switch as the base Auto did, so a key-by-key merge kept the other tab's `false`
        mine.catalystMode = 'prime';
        await mine.saveSettings();

        expect(stored().catalystMode).toBe('prime');
        expect(stored().useCatalyst).toBe(true);
    });

    test("a tab that left the modes alone takes the other tab's pair whole", async () => {
        world.disk.set(KEY, { catalystMode: 'auto', useCatalyst: true, teaMode: 'auto', useCatalyticTea: false });
        const mine = await openTab();
        world.disk.set(KEY, { catalystMode: 'none', useCatalyst: false, teaMode: 'on', useCatalyticTea: true });

        mine.keepPhilo = true;
        await mine.saveSettings();

        expect(stored()).toMatchObject({
            catalystMode: 'none',
            useCatalyst: false,
            teaMode: 'on',
            useCatalyticTea: true,
            keepPhilo: true,
        });
    });

    test('a save the store refused goes out with the next one', async () => {
        world.disk.set(KEY, { itemCostOverrides: { [WIDGET]: 900 } });
        const mine = await openTab();
        world.refuse = true;
        mine.itemCostOverrides = { ...mine.itemCostOverrides, [SHARD]: 50 };
        await mine.saveSettings();
        expect(stored().itemCostOverrides).toEqual({ [WIDGET]: 900 });

        world.refuse = false;
        mine.keepPhilo = true;
        await mine.saveSettings();
        expect(stored().itemCostOverrides).toEqual({ [WIDGET]: 900, [SHARD]: 50 });
        expect(stored().keepPhilo).toBe(true);
    });
});
