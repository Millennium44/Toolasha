/**
 * The savings record is read once and saved on every edit. A goal or a gear target another tab (or a sync pull) saved
 * since must survive this tab's save, one this tab removed stays removed, a goal's level is never paired with the cost
 * the other tab worked out for a different one, and a save the store refused goes out with the next one.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuse: false, unreadable: false }));

// A store that runs a write's fold against the disk in the write's own step, as IndexedDB does
vi.mock('../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, _store, fallback) => (world.disk.has(key) ? structuredClone(world.disk.get(key)) : fallback),
        tryGet: async (key) => {
            if (world.unreadable) return null;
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
vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char1', getCurrentCharacterGameMode: () => 'standard' },
}));
vi.mock('./adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const {
    loadSavingsRecord,
    saveSavingsRecord,
    addAbilityGoal,
    removeAbilityGoal,
    addHouseGoal,
    abilityGoalFor,
    resetAbilityGoals,
    resetHouseGoals,
    flushSavingsWrites,
} = await import('./equipment-savings.js');

const KEY = 'equipmentSavings_char1';
const FIERCE = '/abilities/fierce_aura';
const SPEED = '/abilities/speed_aura';
const DOJO = '/house_rooms/dojo';
const RING = '/items/ring';
const goal = (targetLevel, cost) => ({ targetLevel, cost, label: `Lv${targetLevel}`, updatedAt: 1 });
const stored = () => world.disk.get(KEY);

beforeEach(() => {
    world.disk = new Map();
    world.refuse = false;
    world.unreadable = false;
    resetAbilityGoals({ loaded: false });
    resetHouseGoals({ loaded: false });
});

describe('the savings record saved while another tab saves too', () => {
    test("an ability goal another tab saved after this tab read the record survives this tab's goal", async () => {
        world.disk.set(KEY, { abilities: { [FIERCE]: goal(40, 100) } });
        await loadSavingsRecord();
        // The other tab saves between this tab's read and this tab's save
        world.disk.set(KEY, { abilities: { [FIERCE]: goal(40, 100), [SPEED]: goal(10, 5) } });

        await addHouseGoal({ houseRoomHrid: DOJO, targetLevel: 3, cost: 9 });
        await flushSavingsWrites();

        expect(Object.keys(stored().abilities).sort()).toEqual([FIERCE, SPEED]);
        expect(stored().houses[DOJO].targetLevel).toBe(3);
    });

    test("a goal this tab removed stays removed, and the other tab's goal stays", async () => {
        world.disk.set(KEY, { abilities: { [FIERCE]: goal(40, 100) } });
        await loadSavingsRecord();
        world.disk.set(KEY, { abilities: { [FIERCE]: goal(40, 100), [SPEED]: goal(10, 5) } });

        await removeAbilityGoal(FIERCE);
        await flushSavingsWrites();

        expect(Object.keys(stored().abilities)).toEqual([SPEED]);
    });

    test('a goal re-costed here is never given the level the other tab moved it to', async () => {
        world.disk.set(KEY, { abilities: { [FIERCE]: goal(40, 100) } });
        await loadSavingsRecord();
        world.disk.set(KEY, { abilities: { [FIERCE]: goal(50, 400) } });

        // Same level as the base, a new cost: only the cost differs from what this tab read
        await addAbilityGoal({ abilityHrid: FIERCE, targetLevel: 40, cost: 120, label: 'Lv40' });
        await flushSavingsWrites();

        expect(stored().abilities[FIERCE]).toMatchObject({ targetLevel: 40, cost: 120 });
        expect(abilityGoalFor(FIERCE)).toMatchObject({ targetLevel: 40, cost: 120 });
    });

    test("a gear target another tab added survives this tab's panel save", async () => {
        const mine = { itemHrid: RING, enhancementLevel: 0, noSell: false };
        world.disk.set(KEY, { targets: { [RING]: mine }, noSell: false });
        await loadSavingsRecord();
        const other = { itemHrid: '/items/belt', enhancementLevel: 0 };
        world.disk.set(KEY, { targets: { [RING]: mine, '/items/belt': other }, noSell: false });

        await saveSavingsRecord({ targets: { [RING]: mine }, noSell: true });
        await flushSavingsWrites();

        expect(stored().targets).toEqual({ [RING]: mine, '/items/belt': other });
        expect(stored().noSell).toBe(true);
    });

    test('a save the store refused goes out with the next one', async () => {
        world.disk.set(KEY, { abilities: { [FIERCE]: goal(40, 100) } });
        await loadSavingsRecord();
        world.refuse = true;
        await addAbilityGoal({ abilityHrid: SPEED, targetLevel: 10, cost: 5 });
        expect(Object.keys(stored().abilities)).toEqual([FIERCE]);

        world.refuse = false;
        await addHouseGoal({ houseRoomHrid: DOJO, targetLevel: 3, cost: 9 });
        await flushSavingsWrites();
        expect(Object.keys(stored().abilities).sort()).toEqual([FIERCE, SPEED]);
        expect(stored().houses[DOJO].targetLevel).toBe(3);
    });
});
