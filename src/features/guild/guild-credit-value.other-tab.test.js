/**
 * The shrine plan is read when the planner opens and saved on every edit. A target or a ticked color another tab (or a
 * sync pull) saved since must survive this tab's save, a target this tab cleared must stay cleared, and a save the
 * store refused goes out with the next one.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), unreadable: false, refuse: false }));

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
    default: { getCurrentCharacterId: () => 'char1', on: () => {}, off: () => {} },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { shrinePlanRecord } = await import('./guild-credit-value.js');

const KEY = 'guildShrinePlan_char1';
const XP = '/guild_buffs/xp';
const GOLD = '/guild_buffs/gold';
const RED = '/items/red_credit';
const stored = () => world.disk.get(KEY);

beforeEach(() => {
    world.disk = new Map();
    world.unreadable = false;
    world.refuse = false;
    shrinePlanRecord.reset();
});

/** The planner opened: the plan read back, then edited in place the way its controls do */
async function openPlanner(plan) {
    if (plan) world.disk.set(KEY, plan);
    expect(await shrinePlanRecord.load()).toBe(true);
    return shrinePlanRecord.get();
}

describe('the shrine plan saved while another tab saves too', () => {
    test("a target another tab saved after this tab opened survives this tab's save", async () => {
        const plan = await openPlanner({ targets: { [XP]: 5 }, spendMode: 'auto' });
        // The other tab saves between this tab's read and this tab's save
        world.disk.set(KEY, { targets: { [XP]: 5, [GOLD]: 3 }, spendMode: 'auto', tokenCredits: { [RED]: true } });

        plan.collapsed = true;
        await shrinePlanRecord.save();

        expect(stored()).toEqual({
            targets: { [XP]: 5, [GOLD]: 3 },
            spendMode: 'auto',
            tokenCredits: { [RED]: true },
            collapsed: true,
        });
    });

    test("a target this tab cleared stays cleared, and the other tab's addition stays", async () => {
        const plan = await openPlanner({ targets: { [XP]: 5 } });
        world.disk.set(KEY, { targets: { [XP]: 5, [GOLD]: 3 } });

        delete plan.targets[XP];
        await shrinePlanRecord.save();

        expect(stored()).toEqual({ targets: { [GOLD]: 3 } });
    });

    test('a save the store refused goes out with the next one', async () => {
        const plan = await openPlanner({ targets: { [XP]: 5 } });
        world.refuse = true;
        plan.targets[GOLD] = 4;
        expect(await shrinePlanRecord.save()).toBe(false);
        expect(stored()).toEqual({ targets: { [XP]: 5 } });

        world.refuse = false;
        plan.spendMode = 'gold';
        expect(await shrinePlanRecord.save()).toBe(true);
        expect(stored()).toEqual({ targets: { [XP]: 5, [GOLD]: 4 }, spendMode: 'gold' });
    });

    test('an edit made over a plan that could not be read keeps every stored target', async () => {
        world.disk.set(KEY, { targets: { [XP]: 5 } });
        world.unreadable = true;
        expect(await shrinePlanRecord.load()).toBe(false);
        shrinePlanRecord.get().targets = { [GOLD]: 1 };
        await shrinePlanRecord.save();
        expect(stored()).toEqual({ targets: { [XP]: 5, [GOLD]: 1 } });
    });
});
