/**
 * That the goal list belongs to the character who wrote it.
 *
 * The failure this guards against is quiet: a bare key works perfectly until
 * the second character logs in and inherits the first one's ambitions. So the
 * assertions are about *where* things land in storage, not only about what
 * comes back out.
 *
 * The storage and data-manager doubles follow `utils/character-key.test.js`.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mockDataManager = vi.hoisted(() => ({
    currentCharacterId: 'market123',
    currentGameMode: 'standard',
    getCurrentCharacterId: vi.fn(() => mockDataManager.currentCharacterId),
    getCurrentCharacterGameMode: vi.fn(() => mockDataManager.currentGameMode),
}));

const mockStorage = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        stores,
        storeFor,
        unavailable: false,
        reset() {
            stores.clear();
            mockStorage.unavailable = false;
        },
        get: vi.fn(async (key, storeName = 'settings', defaultValue = null) => {
            const store = storeFor(storeName);
            return store.has(key) && store.get(key) != null ? store.get(key) : defaultValue;
        }),
        tryGet: vi.fn(async (key, storeName = 'settings') => {
            if (mockStorage.unavailable) return null;
            const store = storeFor(storeName);
            return store.has(key) && store.get(key) != null
                ? { found: true, value: structuredClone(store.get(key)) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, storeName = 'settings', _immediate = false, options = {}) => {
            if (mockStorage.unavailable) return false;
            const folded = options?.fold ? options.fold(storeFor(storeName).get(key), value) : undefined;
            storeFor(storeName).set(key, structuredClone(folded === undefined ? value : folded));
            return true;
        }),
        // The read inside the write: a record it cannot read is never written
        update: vi.fn(async (key, mutate, storeName = 'settings') => {
            if (mockStorage.unavailable) return null;
            const store = storeFor(storeName);
            store.set(key, structuredClone(mutate(store.get(key), store.has(key))));
            return { written: true, value: store.get(key) };
        }),
        delete: vi.fn(async (key, storeName = 'settings') => {
            storeFor(storeName).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (storeName = 'settings') => Array.from(storeFor(storeName).keys())),
    };
});

vi.mock('../../core/data-manager.js', () => ({ default: mockDataManager }));
vi.mock('../../core/storage.js', () => ({ default: mockStorage }));

const {
    loadGoals,
    saveGoals,
    addGoal,
    tryAddGoal,
    MAX_GOALS,
    removeGoal,
    loadSnapshot,
    saveSnapshot,
    loadCombatGear,
    saveCombatGear,
    flushGoalWrites,
    mergeGoalLists,
    isGoalTombstone,
    MAX_GOAL_TOMBSTONES,
    _resetGoalsRecord,
    GOALS_KEY,
    SNAPSHOT_KEY,
    COMBAT_GEAR_KEY,
} = await import('./goal-planner-store.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { _resetAdoptionCache } = await import('../../utils/character-key.js');

const settings = () => mockStorage.storeFor('settings');

beforeEach(() => {
    mockStorage.reset();
    mockDataManager.currentCharacterId = 'market123';
    mockDataManager.currentGameMode = 'standard';
    _resetAdoptionCache();
    // Every test here runs as market123, so the record's own "did the character
    // change?" reset never fires between them and the goal list stays in
    // memory. Clearing it is what makes each test start from storage alone.
    _resetGoalsRecord();
});

describe('where goals are written', () => {
    test('under this character, never bare', async () => {
        await saveGoals([{ type: 'gold', amount: 500 }]);

        expect(settings().has(`${GOALS_KEY}_market123`)).toBe(true);
        expect(settings().has(GOALS_KEY)).toBe(false);
    });

    test('the iron cow does not read the market character list', async () => {
        await addGoal({ type: 'gold', amount: 500_000_000 });
        expect(await loadGoals()).toHaveLength(1);

        mockDataManager.currentCharacterId = 'ironcow456';
        expect(await loadGoals()).toEqual([]);

        await addGoal({ type: 'skill', skillHrid: '/skills/enhancing', targetLevel: 110 });
        expect(await loadGoals()).toHaveLength(1);

        mockDataManager.currentCharacterId = 'market123';
        const back = await loadGoals();
        expect(back).toHaveLength(1);
        expect(back[0].type).toBe('gold');
    });

    test('the snapshot is scoped the same way', async () => {
        await saveSnapshot([{ goalId: 'g1', steps: [] }]);

        expect(settings().has(`${SNAPSHOT_KEY}_market123`)).toBe(true);
        expect((await loadSnapshot()).plans).toHaveLength(1);

        mockDataManager.currentCharacterId = 'ironcow456';
        expect(await loadSnapshot()).toBeNull();
    });

    test('the snapshot records when the market was read apart from when it was saved', async () => {
        await saveSnapshot([], undefined, 1234);
        expect((await loadSnapshot()).pricedAt).toBe(1234);

        await saveSnapshot([], undefined, null);
        expect((await loadSnapshot()).pricedAt).toBeNull();

        // A caller that does not know leaves it unrecorded, so a reader falls back to computedAt
        await saveSnapshot([]);
        expect('pricedAt' in (await loadSnapshot())).toBe(false);
    });
});

describe('the goal list', () => {
    test('drops anything that no longer plans, rather than keeping a dead row', async () => {
        settings().set(`${GOALS_KEY}_market123`, [
            { id: 'a', type: 'gold', amount: 500 },
            { id: 'b', type: 'gold', amount: 0 },
            { id: 'c', type: 'nonsense' },
        ]);

        const goals = await loadGoals();
        expect(goals.map((goal) => goal.id)).toEqual(['a']);
    });

    test('a second press of Add is a mistake, not a second goal', async () => {
        await addGoal({ type: 'house', roomHrid: '/house_rooms/observatory', targetLevel: 8 });
        const after = await addGoal({ type: 'house', roomHrid: '/house_rooms/observatory', targetLevel: 8 });

        expect(after).toHaveLength(1);
    });

    test('but a different level is a different goal', async () => {
        await addGoal({ type: 'house', roomHrid: '/house_rooms/observatory', targetLevel: 8 });
        const after = await addGoal({ type: 'house', roomHrid: '/house_rooms/observatory', targetLevel: 6 });

        expect(after).toHaveLength(2);
    });

    test('removing one leaves the rest', async () => {
        await addGoal({ id: 'keep', type: 'gold', amount: 100 });
        await addGoal({ id: 'drop', type: 'gold', amount: 200 });

        const after = await removeGoal('drop');
        expect(after.map((goal) => goal.id)).toEqual(['keep']);
        // The goal, and the removed one's tombstone
        const stored = settings().get(`${GOALS_KEY}_market123`);
        expect(stored.filter((element) => !isGoalTombstone(element))).toHaveLength(1);
        expect(stored.filter(isGoalTombstone).map((element) => element.id)).toEqual(['drop']);
    });

    test('a legacy bare list is not inherited by anybody', async () => {
        // Nothing ever wrote one, and if something does it belongs to whoever
        // wrote it — goals are authored, not derived
        settings().set(GOALS_KEY, [{ id: 'legacy', type: 'gold', amount: 999 }]);

        expect(await loadGoals()).toEqual([]);
        expect(settings().has(GOALS_KEY)).toBe(false);
    });
});

describe('a character switch inside a read-modify-write', () => {
    test("addGoal does not fold the departing character's goals into the arriving one", async () => {
        settings().set(`${GOALS_KEY}_market123`, [{ id: 'main-a', type: 'gold', amount: 100 }]);
        settings().set(`${GOALS_KEY}_alt456`, [{ id: 'alt-a', type: 'gold', amount: 200 }]);

        // The read was issued for market123; the player is on the alt by the
        // time it answers, and `saveGoals` resolves its key when it runs
        mockStorage.tryGet.mockImplementationOnce(async (key, storeName = 'settings') => {
            mockDataManager.currentCharacterId = 'alt456';
            const store = mockStorage.storeFor(storeName);
            return store.has(key) && store.get(key) != null
                ? { found: true, value: structuredClone(store.get(key)) }
                : { found: false, value: null };
        });

        await addGoal({ type: 'gold', amount: 999 });
        await flushGoalWrites();

        // The alt's own list is untouched: no main goal folded in, and nothing
        // of theirs pushed off the end by one
        expect(settings().get(`${GOALS_KEY}_alt456`)).toEqual([{ id: 'alt-a', type: 'gold', amount: 200 }]);
    });

    test('saveCombatGear never files one character’s loadout under another', async () => {
        settings().set(`${COMBAT_GEAR_KEY}_market123`, { preferred: 'Ranged', baseline: null });

        // The switch lands while the write is on its way
        const saving = saveCombatGear({ baseline: { savedAt: 12, signature: 'sword+5' } });
        mockDataManager.currentCharacterId = 'alt456';
        await saving;

        expect(settings().has(`${COMBAT_GEAR_KEY}_alt456`)).toBe(false);
    });

    test('saveSnapshot refuses a write for a character the planner has left', async () => {
        await saveSnapshot([{ goalId: 'a' }], 'market123');
        expect(settings().has(`${SNAPSHOT_KEY}_market123`)).toBe(true);

        mockDataManager.currentCharacterId = 'alt456';
        await saveSnapshot([{ goalId: 'a' }], 'market123');

        expect(settings().has(`${SNAPSHOT_KEY}_alt456`)).toBe(false);
    });
});

describe('the combat gear record', () => {
    test('starts empty rather than undefined, so nothing has to guard it', async () => {
        expect(await loadCombatGear()).toEqual({ preferred: null, baseline: null });
    });

    test('a patch leaves the half it did not touch alone', async () => {
        await saveCombatGear({ preferred: 'Ranged' });
        await saveCombatGear({ baseline: { savedAt: 12, signature: 'sword+5' } });

        expect(await loadCombatGear()).toEqual({
            preferred: 'Ranged',
            baseline: { savedAt: 12, signature: 'sword+5' },
        });
    });

    test('a record that cannot be read keeps the chosen loadout when a new baseline is saved', async () => {
        await saveCombatGear({ preferred: 'Ranged' });
        const baseline = { savedAt: 12, signature: 'sword+5' };
        // The first read fails; storage is back by the write
        const read = mockStorage.get.getMockImplementation();
        mockStorage.get.mockImplementation(async (_key, _store, fallback = null) => fallback);
        await saveCombatGear({ baseline });
        mockStorage.get.mockImplementation(read);
        expect(settings().get(`${COMBAT_GEAR_KEY}_market123`).preferred).toBe('Ranged');

        mockStorage.unavailable = true;
        await saveCombatGear({ baseline: { savedAt: 99, signature: 'bow' } });
        mockStorage.unavailable = false;
        expect((await loadCombatGear()).preferred).toBe('Ranged');
    });

    test('belongs to the character who fights in it', async () => {
        await saveCombatGear({ preferred: 'Ranged' });
        expect(settings().has(`${COMBAT_GEAR_KEY}_market123`)).toBe(true);

        mockDataManager.currentCharacterId = 'other456';
        expect(await loadCombatGear()).toEqual({ preferred: null, baseline: null });
    });

    test('a baseline with no timestamp is not a baseline', async () => {
        settings().set(`${COMBAT_GEAR_KEY}_market123`, { baseline: { signature: 'sword+5' } });
        expect((await loadCombatGear()).baseline).toBeNull();
    });
});

describe('a full goal list', () => {
    const gold = (index) => ({ id: `g${index}`, type: 'gold', amount: 1_000 + index, createdAt: index });
    const fill = (count) => saveGoals(Array.from({ length: count }, (_, index) => gold(index)));

    test('the bound is a hundred', () => {
        // Planning alone is cheap (about 0.03 ms a skill goal, goal-planner.bench.test.js), but with
        // inventory reservations on each goal also writes one, serially; that is what a long list pays for
        expect(MAX_GOALS).toBe(100);
    });

    test('the goal that fills the list is added, and says so', async () => {
        await fill(MAX_GOALS - 1);
        const result = await tryAddGoal({ type: 'gold', amount: 999_999 });
        expect(result.outcome).toBe('added');
        expect(result.goals).toHaveLength(MAX_GOALS);
    });

    test('the next one is refused, says the list is full, and leaves every goal in place', async () => {
        await fill(MAX_GOALS);
        const result = await tryAddGoal({ type: 'gold', amount: 999_999 });
        expect(result.outcome).toBe('full');
        expect(result.goals).toHaveLength(MAX_GOALS);
        expect((await loadGoals()).map((entry) => entry.id)).toEqual(
            Array.from({ length: MAX_GOALS }, (_, index) => `g${index}`)
        );
    });

    test('addGoal still answers with the list alone', async () => {
        await fill(MAX_GOALS);
        const goals = await addGoal({ type: 'gold', amount: 999_999 });
        expect(Array.isArray(goals)).toBe(true);
        expect(goals).toHaveLength(MAX_GOALS);
    });

    test('a repeat of a goal already there is a duplicate even on a full list, not "full"', async () => {
        await fill(MAX_GOALS);
        const result = await tryAddGoal({ type: 'gold', amount: 1_000 });
        expect(result.outcome).toBe('duplicate');
    });

    test('a form that makes no goal, and an empty list, are told apart from a full one', async () => {
        expect((await tryAddGoal({ type: 'nonsense' })).outcome).toBe('invalid');
        expect((await tryAddGoal({ type: 'gold', amount: 5 })).outcome).toBe('added');
    });

    test('a list a sync pull grew past the bound is saved whole and still refuses a new goal', async () => {
        await saveGoals(Array.from({ length: MAX_GOALS + 7 }, (_, index) => gold(index)));
        expect(await loadGoals()).toHaveLength(MAX_GOALS + 7);
        expect((await tryAddGoal({ type: 'gold', amount: 999_999 })).outcome).toBe('full');
        const after = await removeGoal('g0');
        expect(after).toHaveLength(MAX_GOALS + 6);
    });
});

describe('the goal list and a store that cannot be read', () => {
    const goalsKey = () => `${GOALS_KEY}_market123`;
    const ids = (goals) => goals.map((goal) => goal.id);

    test('a load that cannot be made keeps the list in hand rather than blanking it', async () => {
        await saveGoals([{ id: 'a', type: 'gold', amount: 500 }]);
        expect(ids(await loadGoals())).toEqual(['a']);

        mockStorage.unavailable = true;
        expect(ids(await loadGoals())).toEqual(['a']);
    });

    test("but not another character's list", async () => {
        await saveGoals([{ id: 'a', type: 'gold', amount: 500 }]);
        await loadGoals();
        mockDataManager.currentCharacterId = 'ironcow456';
        mockStorage.unavailable = true;
        expect(await loadGoals()).toEqual([]);
    });

    test('adding a goal while the store cannot be read writes nothing over it', async () => {
        settings().set(goalsKey(), [{ id: 'a', type: 'gold', amount: 500 }]);
        mockStorage.unavailable = true;

        const after = await addGoal({ id: 'b', type: 'gold', amount: 900 });
        // What the caller sees is the goal it added on top of what could be
        // had; what is stored is untouched
        expect(ids(after)).toEqual(['b']);
        mockStorage.unavailable = false;
        expect(ids(settings().get(goalsKey()))).toEqual(['a']);
    });

    test('a save before the list was read back loses no stored goal', async () => {
        settings().set(goalsKey(), [{ id: 'a', type: 'gold', amount: 500 }]);
        mockStorage.unavailable = true;
        await loadGoals();
        mockStorage.unavailable = false;

        await saveGoals([{ id: 'b', type: 'gold', amount: 900 }]);
        await flushGoalWrites();
        expect(ids(settings().get(goalsKey())).sort()).toEqual(['a', 'b']);
    });

    test('after a readable load a removal sticks', async () => {
        settings().set(goalsKey(), [
            { id: 'a', type: 'gold', amount: 500 },
            { id: 'b', type: 'gold', amount: 900 },
        ]);
        await removeGoal('a');
        expect(
            ids(
                settings()
                    .get(goalsKey())
                    .filter((element) => !isGoalTombstone(element))
            )
        ).toEqual(['b']);
    });

    test('once storage is back, the next save lands', async () => {
        settings().set(goalsKey(), [{ id: 'a', type: 'gold', amount: 500 }]);
        mockStorage.unavailable = true;
        await addGoal({ id: 'b', type: 'gold', amount: 900 });
        expect(ids(settings().get(goalsKey()))).toEqual(['a']);

        mockStorage.unavailable = false;
        // The list is read back fresh, so the add is made against the real
        // list this time and lands beside it
        await addGoal({ id: 'b', type: 'gold', amount: 900 });
        expect(ids(settings().get(goalsKey())).sort()).toEqual(['a', 'b']);
    });
});

describe('a stored goal that has no id', () => {
    test('is never shown, and a save that folds in another tab prunes it as before rather than keeping it', async () => {
        const key = `${GOALS_KEY}_market123`;
        settings().set(key, [{ type: 'gold', amount: 500, createdAt: 1 }]);
        expect(await loadGoals()).toEqual([]);

        // Another tab adds a goal, so this tab's save has to fold rather than write its list as it is
        settings().set(key, [
            { type: 'gold', amount: 500, createdAt: 1 },
            { id: 'goal-gold-2-1', type: 'gold', amount: 700, createdAt: 2 },
        ]);
        await saveGoals([{ type: 'gold', amount: 900 }]);

        const stored = settings().get(key);
        expect(stored.map((goal) => goal.amount).sort()).toEqual([700, 900]);
        expect(stored.every((goal) => goal.id)).toBe(true);
    });
});

describe('a goal another tab added', () => {
    test('survives every later save of this tab, and a removal made here still goes through', async () => {
        const key = `${GOALS_KEY}_market123`;
        const gold = (id, amount) => ({ id, type: 'gold', amount, createdAt: amount });
        const ids = (goals) => goals.map((goal) => goal.id);
        settings().set(key, [gold('a', 100)]);
        const held = await loadGoals();
        settings().set(key, [gold('a', 100), gold('other', 200), gold('another', 300)]);

        const once = [...held, gold('b', 400)];
        await saveGoals(once);
        const twice = [...once, gold('c', 500)];
        await saveGoals(twice);
        expect(ids(settings().get(key)).sort()).toEqual(['a', 'another', 'b', 'c', 'other']);

        await saveGoals(twice.filter((goal) => goal.id !== 'a'));
        expect(ids(settings().get(key)).sort()).toEqual(['another', 'b', 'c', 'other']);
    });
});

describe('merging two devices goal lists', () => {
    const goal = (id, createdAt, extra = {}) => ({
        id,
        type: 'gold',
        amount: 1000,
        createdAt,
        ...extra,
    });

    test('the union keeps goals added on either device', () => {
        const merged = mergeGoalLists([goal('a', 1000)], [goal('b', 2000)]);

        expect(merged.map((entry) => entry.id)).toEqual(['a', 'b']);
    });

    test('the same id resolves to the later createdAt, in either direction', () => {
        const old = [goal('a', 1000, { amount: 1 })];
        const fresh = [goal('a', 9000, { amount: 2 })];

        expect(mergeGoalLists(old, fresh)[0].amount).toBe(2);
        expect(mergeGoalLists(fresh, old)[0].amount).toBe(2);
    });

    test('a stamp-less legacy goal loses to a stamped copy of the same id', () => {
        const legacy = [{ id: 'a', type: 'gold', amount: 1 }];
        const stamped = [goal('a', 5000, { amount: 2 })];

        expect(mergeGoalLists(legacy, stamped)[0].amount).toBe(2);
        expect(mergeGoalLists(stamped, legacy)[0].amount).toBe(2);
    });

    test('an id-less entry is dropped rather than merged under undefined', () => {
        expect(mergeGoalLists([{ type: 'gold', amount: 1 }], [goal('a', 1)])).toEqual([goal('a', 1)]);
    });

    test('a non-array or absent side merges to the side that is a list', () => {
        expect(mergeGoalLists(null, [goal('a', 1)])).toEqual([goal('a', 1)]);
        expect(mergeGoalLists([goal('a', 1)], null)).toEqual([goal('a', 1)]);
        expect(mergeGoalLists(undefined, undefined)).toEqual([]);
    });

    test('the union keeps every goal either device was asked for, oldest first', () => {
        const local = Array.from({ length: 30 }, (_, index) => goal(`local-${index}`, index));
        const incoming = Array.from({ length: 30 }, (_, index) => goal(`remote-${index}`, 1000 + index));

        const merged = mergeGoalLists(local, incoming);

        expect(merged).toHaveLength(60);
        expect(merged.slice(0, 30).map((entry) => entry.id)).toEqual(local.map((entry) => entry.id));
    });

    test('two devices that both filled their lists lose no goal in either merge direction', () => {
        // Each device is capped by `addGoal` at MAX_GOALS, so "local is full" is the ordinary case. The union
        // used to be cut back to MAX_GOALS, which discarded the newest goals of whoever pulled — goals somebody
        // asked for, gone from both stores after the write
        const a = Array.from({ length: MAX_GOALS }, (_, index) => goal(`a-${index}`, 2 * index));
        const b = Array.from({ length: MAX_GOALS }, (_, index) => goal(`b-${index}`, 2 * index + 1));

        const forwards = mergeGoalLists(a, b);
        const backwards = mergeGoalLists(b, a);

        expect(forwards).toHaveLength(2 * MAX_GOALS);
        expect(forwards.map((entry) => entry.id)).toEqual(backwards.map((entry) => entry.id));
        expect(new Set(forwards.map((entry) => entry.id)).size).toBe(2 * MAX_GOALS);
    });

    test('a goal on both devices counts once, at exactly the bound', () => {
        const full = Array.from({ length: MAX_GOALS }, (_, index) => goal(`g-${index}`, index));
        expect(mergeGoalLists(full, full)).toHaveLength(MAX_GOALS);
        expect(mergeGoalLists(full, [goal('extra', 5000)])).toHaveLength(MAX_GOALS + 1);
    });

    test('absence alone is not a removal: a goal with no tombstone on either side is kept', () => {
        expect(mergeGoalLists([], [goal('a', 1)]).map((entry) => entry.id)).toEqual(['a']);
        expect(mergeGoalLists([goal('a', 1)], []).map((entry) => entry.id)).toEqual(['a']);
    });
});

describe('tryAddGoal says whether the goal was saved', () => {
    const gold = { id: 'g1', type: 'gold', amount: 12_345 };
    const real = mockStorage.set.getMockImplementation();
    let unsavedCharacters = 0;

    beforeEach(() => {
        // A failed write stays asked for and folds into that key's next write, by design; each test gets a
        // character of its own so none inherits another's
        mockDataManager.currentCharacterId = `unsaved-${++unsavedCharacters}`;
    });
    afterEach(() => {
        mockStorage.set.mockImplementation(real);
        _resetGoalsRecord();
    });

    test('a landed save is "added" and is on disk', async () => {
        const result = await tryAddGoal(gold);
        expect(result.outcome).toBe('added');
        expect(settings().get(`${GOALS_KEY}_${mockDataManager.currentCharacterId}`)).toHaveLength(1);
    });

    test('a refused write is "unsaved": the goal is on the returned list but not on disk', async () => {
        mockStorage.set.mockImplementation(async () => false);
        const result = await tryAddGoal(gold);

        expect(result.outcome).toBe('unsaved');
        expect(result.goals.map((entry) => entry.id)).toEqual(['g1']);
        expect(settings().has(`${GOALS_KEY}_${mockDataManager.currentCharacterId}`)).toBe(false);
    });

    test('a throwing write is "unsaved" too', async () => {
        mockStorage.set.mockImplementation(async () => {
            throw new Error('disk gone');
        });
        expect((await tryAddGoal(gold)).outcome).toBe('unsaved');
    });

    test('the held goal is carried by the next save once storage recovers, without a duplicate', async () => {
        mockStorage.set.mockImplementation(async () => false);
        await tryAddGoal(gold);
        mockStorage.set.mockImplementation(real);

        const second = await tryAddGoal({ id: 'g2', type: 'gold', amount: 99_999 });

        expect(second.outcome).toBe('added');
        expect(
            settings()
                .get(`${GOALS_KEY}_${mockDataManager.currentCharacterId}`)
                .map((entry) => entry.id)
        ).toEqual(['g1', 'g2']);
    });

    test('pressing Add again on a goal that is only held says "unsaved" again, then "added" once storage works', async () => {
        mockStorage.set.mockImplementation(async () => false);
        await tryAddGoal(gold);
        expect((await tryAddGoal({ ...gold, id: 'again' })).outcome).toBe('unsaved');
        mockStorage.set.mockImplementation(real);
        expect((await tryAddGoal({ ...gold, id: 'again' })).outcome).toBe('added');
        expect(settings().get(`${GOALS_KEY}_${mockDataManager.currentCharacterId}`)).toHaveLength(1);
        expect((await tryAddGoal({ ...gold, id: 'third' })).outcome).toBe('duplicate');
    });

    test('a duplicate, an invalid form and a full list write nothing and are not "unsaved"', async () => {
        await tryAddGoal(gold);
        expect((await tryAddGoal({ ...gold, id: 'other' })).outcome).toBe('duplicate');
        expect((await tryAddGoal({ type: 'nonsense' })).outcome).toBe('invalid');
    });
});

describe('a removed goal and a sync fold with an earlier copy of the list', () => {
    // With one device, every automatic push folds this device's list with the gist's, which is this device's
    // own earlier upload: before tombstones the union put a removed goal back, and the next pull wrote it here
    const key = `${GOALS_KEY}_market123`;
    const stored = () => structuredClone(settings().get(key));
    const live = (list) => list.filter((element) => !isGoalTombstone(element)).map((goal) => goal.id);
    const fold = () => mergeForKey('settings', key);
    let clock;
    let nowSpy;

    beforeEach(() => {
        clock = 1_700_000_000_000;
        nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1000));
    });
    afterEach(() => nowSpy.mockRestore());

    /** Three goals, the middle one removed: the copies before and after */
    async function threeLessOne() {
        await addGoal({ id: 'a', type: 'gold', amount: 100 });
        await addGoal({ id: 'b', type: 'gold', amount: 200 });
        await addGoal({ id: 'c', type: 'gold', amount: 300 });
        const before = stored();
        await removeGoal('b');
        return { before, after: stored() };
    }

    test('the fold with the earlier copy hands back this device’s list, so a push finds no news', async () => {
        const { before, after } = await threeLessOne();
        const { merge, foldPull } = fold();

        expect(merge(after, before)).toEqual(after);
        expect(foldPull(after, merge(after, before))).toEqual(after);
        expect(live(merge(before, after))).toEqual(['a', 'c']);
        expect((await loadGoals()).map((goal) => goal.id)).toEqual(['a', 'c']);
    });

    test('an older build’s copy, which has no tombstones, does not bring the goal back', async () => {
        const { before, after } = await threeLessOne();
        const older = before.filter((element) => !isGoalTombstone(element));

        expect(live(fold().merge(after, older))).toEqual(['a', 'c']);
        expect(live(fold().merge(older, after))).toEqual(['a', 'c']);
    });

    test('the same goal added again is a new goal, and the old tombstone does not take it', async () => {
        const { before, after } = await threeLessOne();
        const again = await tryAddGoal({ type: 'gold', amount: 200 });
        expect(again.outcome).toBe('added');
        const readded = again.goals.find((goal) => goal.amount === 200).id;
        const now = stored();

        for (const earlier of [before, after]) {
            expect(fold().merge(now, earlier)).toEqual(now);
            expect(live(fold().merge(earlier, now))).toEqual(['a', 'c', readded]);
        }
    });

    test('removing a second goal keeps the first one’s tombstone', async () => {
        const { before } = await threeLessOne();
        await removeGoal('c');
        const now = stored();

        expect(now.filter(isGoalTombstone).map((element) => element.id)).toEqual(['b', 'c']);
        expect(fold().merge(now, before)).toEqual(now);
    });

    test('removing a goal that is not on the list writes no tombstone', async () => {
        await addGoal({ id: 'a', type: 'gold', amount: 100 });
        await removeGoal('nowhere');
        expect(stored().filter(isGoalTombstone)).toEqual([]);
    });

    test('tombstones are bounded, newest kept, and the bound reads no clock', () => {
        const graves = Array.from({ length: MAX_GOAL_TOMBSTONES + 50 }, (_, index) => ({
            id: `gone-${index}`,
            removedAt: 1_700_000_000_000 + index,
        }));
        const merged = mergeGoalLists(graves.slice(0, 120), graves.slice(120));

        expect(merged).toHaveLength(MAX_GOAL_TOMBSTONES);
        expect(merged.map((element) => element.id)).not.toContain('gone-0');
        expect(merged.at(-1).id).toBe(`gone-${MAX_GOAL_TOMBSTONES + 49}`);
        expect(mergeGoalLists(merged, merged)).toEqual(merged);
    });

    test('a tombstone with no usable stamp removes nothing', () => {
        const goal = { id: 'a', type: 'gold', amount: 1, createdAt: 5 };
        for (const removedAt of [0, -1, 'soon', null, true, Infinity]) {
            expect(live(mergeGoalLists([goal], [{ id: 'a', removedAt }]))).toEqual(['a']);
        }
    });
});

describe('saving a goal', () => {
    test('sends the queued write at once, so Add and Remove do not wait out the save debounce', async () => {
        // Storage as it is: a debounced write answers only when its timer fires or a flush sends it
        const queued = [];
        const set = mockStorage.set.getMockImplementation();
        mockStorage.set.mockImplementation(
            (...args) => new Promise((resolve) => queued.push(async () => resolve(await set(...args))))
        );
        mockStorage.flushAll = vi.fn(async () => {
            for (const write of queued.splice(0)) await write();
        });
        const soon = (promise) =>
            Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 500))]);
        try {
            const added = await soon(tryAddGoal({ type: 'gold', amount: 123456 }));
            expect(added.outcome).toBe('added');
            const left = await soon(removeGoal(added.goals[added.goals.length - 1].id));
            expect(left).not.toBe('still waiting');
        } finally {
            mockStorage.set.mockImplementation(set);
            delete mockStorage.flushAll;
        }
    });
});
