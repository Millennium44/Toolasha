/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    character: 'c1',
    stored: new Map(),
    unreadable: false,
    failWrites: false,
    handlers: new Map(),
    plan: null,
    opened: [],
    onWrite: null,
    holdRead: null,
    inventory: [],
    writes: 0,
    teardown: new Set(),
    characterData: { guild: { id: 1 } },
    buffLevel: 0,
    buffsKnown: true,
    pays: {},
    payError: false,
}));

vi.mock('../../core/data-manager.js', () => {
    const items = {
        '/items/log': { name: 'Log' },
        '/items/lumber': { name: 'Lumber' },
        '/items/coin': { name: 'Coin' },
        '/items/silk': {
            name: 'Silk',
            guildCreditConversions: [{ creditItemHrid: '/items/blue_guild_credit', itemCount: 4, creditCount: 1 }],
        },
    };
    const guildBuffDetailMap = {
        '/guild_buffs/tempo_skilling': {
            shrineHrid: '/guild_shrines/tempo',
            isCombat: false,
            levelCosts: {
                1: { guildTokenCost: 1, creditCosts: [{ itemHrid: '/items/blue_guild_credit', count: 10 }] },
            },
        },
    };
    return {
        default: {
            getCurrentCharacterId: () => game.character,
            getInitClientData: () => ({
                itemDetailMap: items,
                actionDetailMap: {},
                guildBuffDetailMap,
                skillDetailMap: { '/skills/crafting': { name: 'Crafting' } },
                houseRoomDetailMap: { '/house_rooms/garden': { name: 'Garden', upgradeCostsMap: { 1: [], 2: [] } } },
            }),
            getHouseRoomLevel: () => 0,
            get characterData() {
                return game.characterData;
            },
            getItemDetails: (hrid) => items[hrid] ?? null,
            getCharacterGuildBuffLevel: () => game.buffLevel,
            isGuildBuffMapKnown: () => game.buffsKnown,
            getBuffStateVersion: () => 1,
            getInventory: () => game.inventory,
            on: (event, handler) => game.handlers.set(event, handler),
            off: (event) => game.handlers.delete(event),
        },
    };
});
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        Z_FLOATING_PANEL: 100,
        Z_HUD: 10,
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_key, _store, fallback = null) => fallback,
        setJSON: async () => true,
        tryGet: async (key) => {
            if (game.unreadable) return null;
            const read = game.stored.has(key)
                ? { found: true, value: structuredClone(game.stored.get(key)) }
                : { found: false, value: null };
            await game.holdRead;
            return read;
        },
        update: async (key, mutate) => {
            if (game.failWrites) return null;
            if (key.startsWith('craftPlannerTargets_')) game.writes += 1;
            const next = mutate(structuredClone(game.stored.get(key)));
            if (next !== undefined) game.stored.set(key, structuredClone(next));
            return { written: next !== undefined };
        },
        onWrite: (listener) => {
            game.onWrite = listener;
            return () => (game.onWrite = null);
        },
        onBeforeTeardown: (listener) => {
            game.teardown.add(listener);
            return () => game.teardown.delete(listener);
        },
    },
}));
vi.mock('../../utils/drop-sources.js', () => ({
    zonesDroppingItem: (itemHrid) => (itemHrid === '/items/log' ? [{ zoneHrid: '/actions/combat/a' }] : []),
}));
vi.mock('../../utils/combat-zone-open.js', () => ({
    openCombatZoneAtTier: async () => ({ opened: true, tierConfirmed: true, filled: true }),
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => null } }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: (hrid) => game.opened.push(hrid) > 0,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    INVENTORY_LOCATION: '/item_locations/inventory',
    ensureReservationsLoaded: async () => {},
    onReservationsChanged: () => () => {},
}));
vi.mock('./craft-plan.js', () => ({
    buildCraftPlan: (targets) => game.plan(targets),
    queueBlockerLine: () => '',
    readCraftPlanState: () => ({}),
    wayToGet: () => ({ kind: 'craft' }),
    defaultShrinePays: () => {
        if (game.payError) throw new Error('unreadable');
        return { ...game.pays };
    },
}));

const { default: craftPlanner, craftPlannerHandoff } = await import('./craft-planner-ui.js');
const { BestZoneBox } = await import('../combat-sim/best-zone-box.js');
const {
    addTarget,
    changeCraftTargets,
    countsTime,
    loadCraftTargets,
    lowerStart,
    markDone,
    mergeCraftTargets,
    moveTarget,
    removeTarget,
    savedBuys,
    setAmount,
    setBuys,
    setCountTime,
    setPaused,
    setPick,
    shownTargets,
} = await import('./craft-targets-store.js');

const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { restampRestoredRecord } = await import('../../utils/restored-curated-records.js');

const target = (id, extra = {}) => ({ id, type: 'item', itemHrid: '/items/log', count: 5, addedAt: 1, ...extra });
const record = (...edits) => {
    const next = mergeCraftTargets(null, null);
    for (const edit of edits) edit(next);
    return next;
};
const ids = (list) => shownTargets(list).map((entry) => entry.id);

const emptyPlan = () => ({ ready: true, targets: [], gather: [], steps: [], other: [], unknown: [], endless: [] });
const row = (extra = {}) => ({ itemHrid: '/items/log', need: 10, have: 4, coming: 0, short: 6, ...extra });

/** The page's text, with each row's number field read as its number */
const body = () => {
    const copy = document.body.cloneNode(true);
    const shown = document.querySelectorAll('[data-craft-amount]');
    copy.querySelectorAll('[data-craft-amount]').forEach((node, index) => node.replaceWith(shown[index].value));
    return copy.textContent;
};
const settle = () => vi.advanceTimersByTimeAsync(0);
const press = (label) => [...document.querySelectorAll('button')].find((node) => node.textContent === label).click();
async function open() {
    craftPlanner.initialize();
    craftPlanner.panel.show();
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(game, { character: 'c1', unreadable: false, failWrites: false, opened: [], writes: 0 });
    game.inventory = [{ itemHrid: '/items/log', count: 7, enhancementLevel: 0 }];
    craftPlanner.mode = 'more';
    game.stored.clear();
    game.plan = () => emptyPlan();
});
afterEach(() => {
    craftPlanner.disable();
    craftPlanner.unsavedBy.clear();
    craftPlanner.lows.clear();
    craftPlanner.lowSavedAt = 0;
    game.holdRead = null;
    delete document.hidden;
    document.body.replaceChildren();
    vi.useRealTimers();
});

describe('saved targets', () => {
    it('keeps what two devices add, and a removal stays removed', () => {
        const both = record(addTarget(target('a')));
        const one = record(addTarget(target('a')), addTarget(target('b', { addedAt: 2 })));
        const other = record(
            addTarget(target('a')),
            removeTarget('a'),
            addTarget(target('c', { addedAt: 3, type: 'from a newer build' }))
        );

        const merged = mergeCraftTargets(one, other);

        expect(ids(merged)).toEqual(['b']);
        expect(merged.targets.c.type).toBe('from a newer build');
        expect(ids(mergeCraftTargets(merged, both))).toEqual(['b']);
        expect(mergeCraftTargets(other, one)).toEqual(merged);
    });

    it('keeps a restored pick over one the gist holds', () => {
        const shrine = { id: 's', type: 'shrine', buffHrid: 'b', targetLevel: 2, addedAt: 1, pays: {} };
        const backup = record(addTarget(shrine), setPick('s', 'blue', 'backup'));
        vi.advanceTimersByTime(10);
        const gist = record(addTarget(shrine), setPick('s', 'blue', 'later'));
        vi.advanceTimersByTime(1000);

        const restored = restampRestoredRecord('craftPlannerTargets_c1', backup);

        expect(mergeCraftTargets(restored, gist).targets.s.pays).toEqual({ blue: 'backup' });
    });

    it('keeps the newest pick of each color from two devices', () => {
        const shrine = { id: 's', type: 'shrine', buffHrid: 'b', targetLevel: 2, addedAt: 1, pays: {} };
        const one = record(addTarget(shrine), setPick('s', 'blue', 'silk'), setPick('s', 'red', 'old'));
        vi.advanceTimersByTime(10);
        const other = record(addTarget(shrine), setPick('s', 'red', 'tokens'));
        const moved = structuredClone(one);
        Object.assign(moved.targets.s, { pos: 3, posAt: Date.now() + 1000 });

        for (const merged of [mergeCraftTargets(moved, other), mergeCraftTargets(other, moved)]) {
            expect(merged.targets.s.pays).toEqual({ blue: 'silk', red: 'tokens' });
        }
    });

    /**
     * One target through the merge of a build that knows neither `edit` nor `pause` (main at b9b8be439): the copy
     * moved last field by field, then the first done mark and the newest start
     */
    const oldMerge = (a, b) => {
        const copies = [a, b].sort(
            (x, y) => (x.posAt || 0) - (y.posAt || 0) || JSON.stringify(x).localeCompare(JSON.stringify(y))
        );
        const merged = Object.assign({}, ...copies);
        const [done] = copies.filter((copy) => copy.doneAt).sort((x, y) => x.doneAt - y.doneAt);
        if (done) Object.assign(merged, { doneAt: done.doneAt, reached: done.reached });
        const [started] = copies.filter((copy) => copy.startAt).sort((x, y) => y.startAt - x.startAt);
        if (started) Object.assign(merged, { start: started.start, startAt: started.startAt });
        return merged;
    };
    /** The record with one target as given */
    const withTarget = (list, entry) => ({ ...list, targets: { ...list.targets, [entry.id]: entry } });

    it.each([
        ['the edit first', true],
        ['the pause first', false],
    ])('keeps an edit and a pause made apart, with %s, through an older build too', (_name, editFirst) => {
        const base = record(addTarget(fresh('a', 5)));
        const edited = structuredClone(base);
        const paused = structuredClone(base);
        const steps = [() => setAmount('a', 15)(edited), () => setPaused('a', true)(paused)];
        for (const step of editFirst ? steps : steps.reverse()) {
            vi.advanceTimersByTime(10);
            step();
        }
        const throughOld = structuredClone(base);
        throughOld.targets.a = oldMerge(oldMerge(base.targets.a, edited.targets.a), paused.targets.a);

        for (const [x, y] of [
            [edited, paused],
            [paused, edited],
            [throughOld, mergeCraftTargets(edited, paused)],
        ]) {
            const merged = mergeCraftTargets(x, y).targets.a;
            expect(merged).toMatchObject({ count: 15, start: 5, pause: { on: true } });
            expect(merged.startAt).toBe(base.targets.a.startAt);
        }
    });

    it('keeps the newest buy or make of each item from two devices, and a restored one over both', () => {
        const base = record(addTarget(target('a')), setBuys([['log', true]]));
        const one = structuredClone(base);
        const other = structuredClone(base);
        vi.advanceTimersByTime(10);
        setBuys([['lumber', true]])(one);
        setCountTime(false)(one);
        vi.advanceTimersByTime(10);
        // An item this build may not know is carried along
        setBuys([
            ['log', false],
            ['from a newer build', true],
        ])(other);

        for (const merged of [mergeCraftTargets(one, other), mergeCraftTargets(other, one)]) {
            expect(savedBuys(merged)).toEqual(['from a newer build', 'lumber']);
            expect(countsTime(merged)).toBe(false);
            expect(ids(merged)).toEqual(['a']);
        }
        // A build that knows neither merges the record's other fields whole
        const throughOld = mergeCraftTargets({ ...one, ...other, targets: one.targets }, one);
        expect(savedBuys(throughOld)).toEqual(['from a newer build', 'lumber']);

        vi.advanceTimersByTime(1000);
        const restored = restampRestoredRecord('craftPlannerTargets_c1', base);
        expect(savedBuys(mergeCraftTargets(restored, other))).toEqual(['from a newer build', 'log']);
        for (const damaged of [[], 'x', { log: 'x' }]) {
            const read = mergeCraftTargets({ ...base, buys: damaged }, null);
            expect([ids(read), savedBuys(read)]).toEqual([['a'], []]);
        }
    });

    it('opens a done target raised past what met it, and marks no paused or raised one', () => {
        const list = record(addTarget(fresh('a', 5)));
        const done = structuredClone(list);
        // An older build's mark says no count: it stands for the count of its own copy
        Object.assign(done.targets.a, { doneAt: Date.now(), reached: 10 });
        setAmount('a', 15)(list);

        expect(mergeCraftTargets(list, done).targets.a.doneAt).toBeUndefined();
        expect(mergeCraftTargets(done, list).targets.a.doneAt).toBeUndefined();
        markDone('a', 10, 5)(list);
        setPaused('a', true)(list);
        markDone('a', 20, 15)(list);
        expect(list.targets.a.doneAt).toBeUndefined();

        setPaused('a', false)(list);
        markDone('a', 20, 15)(list);
        setAmount('a', 3)(list);
        expect(mergeCraftTargets(list, null).targets.a).toMatchObject({ count: 3, reached: 20 });
    });

    it('takes no done mark worked out for a number changed since, lower or higher', () => {
        // "10 more" and "5 more" with ten held; another tab lowers the first to 5 before its mark is written
        const list = record(addTarget(fresh('a', 0)), addTarget(fresh('b', 0)));
        setAmount('a', 5)(list);
        markDone('a', 10, 10)(list);
        expect([list.targets.a.doneAt, list.targets.b.start]).toEqual([undefined, 0]);

        markDone('a', 5, 5)(list);
        expect([list.targets.a.doneOf, list.targets.b.start]).toEqual([5, 5]);
    });

    // "5 more" from 10, finished on a build that writes no `doneOf`, then raised elsewhere: its merge overwrites the count
    it.each([50, 9])('opens a target an older build finished and another device raised to %i', (raised) => {
        const base = record(addTarget(fresh('a', 10)));
        const old = { ...base.targets.a, doneAt: Date.now(), reached: 15 };
        vi.advanceTimersByTime(10);
        const phone = structuredClone(base);
        setAmount('a', raised)(phone);
        const synced = withTarget(base, oldMerge(old, { ...phone.targets.a, posAt: old.posAt + 1 }));

        expect(synced.targets.a).toMatchObject({ count: raised, reached: 15 });
        expect(mergeCraftTargets(phone, synced).targets.a.doneAt).toBeUndefined();
        expect(mergeCraftTargets(synced, null).targets.a.doneAt).toBeUndefined();
    });

    // A "5 more" from 100 done at 105, then B "25 more" done at 130: raised to 20, A has made 5 of its own
    it.each([
        ['the later one still listed', []],
        ['the later one removed', [removeTarget('b')]],
    ])('counts none of a later "more" when a done one is raised, with %s', (_name, then) => {
        const list = record(addTarget(fresh('a', 100)), addTarget(fresh('b', 100)));
        markDone('a', 105, 5)(list);
        vi.advanceTimersByTime(10);
        markDone('b', 130, 5)(list);
        for (const edit of then) edit(list);
        const before = structuredClone(list);

        setAmount('a', 20)(list);
        expect(list.targets.a.start).toBe(125);
        expect(list.targets.a.doneAt).toBeUndefined();

        // Raised where the mark was not known, so the merge is what opens it
        const unaware = record(addTarget(fresh('a', 100)));
        vi.advanceTimersByTime(10);
        setAmount('a', 20)(unaware);
        expect(mergeCraftTargets(before, unaware).targets.a.start).toBe(125);
        expect(mergeCraftTargets(unaware, before).targets.a.start).toBe(125);
    });

    /** An older build's done mark: no `doneOf`, and no `past` for the targets done before it */
    const oldDone = (list, id, reached, doneAt = Date.now()) => Object.assign(list.targets[id], { doneAt, reached });

    it("keeps a raised target's start through every sync with a build that still holds its done mark", () => {
        let pc = record(addTarget(fresh('a', 100)), addTarget(fresh('b', 100)));
        let phone = structuredClone(pc);
        oldDone(pc, 'a', 105);
        vi.advanceTimersByTime(10);
        oldDone(pc, 'b', 130);
        phone = mergeCraftTargets(phone, pc);
        vi.advanceTimersByTime(10);
        setAmount('a', 20)(phone);
        const sync = () => {
            vi.advanceTimersByTime(10);
            const entries = Object.keys(phone.targets).map((id) => [id, oldMerge(pc.targets[id], phone.targets[id])]);
            pc = { ...pc, targets: Object.fromEntries(entries) };
            phone = mergeCraftTargets(phone, pc);
        };

        for (let round = 0; round < 4; round++) sync();
        expect(phone.targets.a).toMatchObject({ start: 125, count: 20 });
        expect(phone.targets.a.doneAt).toBeUndefined();

        // Sold down to 110, which the window saves; then made again, and raised once more
        lowerStart('a', 110, phone.targets.a.startAt)(phone);
        sync();
        sync();
        expect(phone.targets.a.start).toBe(110);
        setAmount('a', 30)(phone);
        sync();
        sync();
        expect(phone.targets.a.start).toBe(110);
    });

    it.each([
        ['an older build finished the later one, since removed', 1, [removeTarget('b')]],
        ['one write of an older build finished both', 0, []],
    ])('counts none of a later "more" where %s', (_name, apart, then) => {
        const list = record(addTarget(fresh('a', 100)), addTarget(fresh('b', 100)));
        const at = Date.now();
        oldDone(list, 'a', 105, at);
        oldDone(list, 'b', 130, at + apart);
        for (const edit of then) edit(list);

        setAmount('a', 20)(list);

        expect(list.targets.a.start).toBe(125);
    });

    it('restores the edited count an older build left beside the old one', () => {
        const base = record(addTarget(target('a')));
        const edited = structuredClone(base);
        setAmount('a', 20)(edited);
        const backup = withTarget(base, oldMerge(edited.targets.a, { ...base.targets.a, posAt: 2 }));
        expect(backup.targets.a).toMatchObject({ count: 5, edit: { value: 20 } });

        vi.advanceTimersByTime(1000);
        const restored = restampRestoredRecord('craftPlannerTargets_c1', backup);

        expect(mergeCraftTargets(restored, edited).targets.a.count).toBe(20);
    });

    it('keeps a done target done through a restore', () => {
        const backup = record(addTarget(fresh('a', 10)));
        Object.assign(backup.targets.a, { doneAt: Date.now(), reached: 15 });

        vi.advanceTimersByTime(1000);
        const restored = restampRestoredRecord('craftPlannerTargets_c1', backup);

        expect(mergeCraftTargets(restored, null).targets.a.doneAt).toBe(backup.targets.a.doneAt);
    });

    it('keeps a restored count and pause over newer ones in the gist', () => {
        const backup = record(addTarget(target('a')));
        const gist = structuredClone(backup);
        setAmount('a', 9)(gist);
        setPaused('a', true)(gist);

        vi.advanceTimersByTime(1000);
        const restored = restampRestoredRecord('craftPlannerTargets_c1', backup);

        expect(mergeCraftTargets(restored, gist).targets.a).toMatchObject({ count: 5, pause: { on: false } });
    });

    it('moves a target over what is stored, per character', async () => {
        await changeCraftTargets('c1', addTarget(target('a')), addTarget(target('b', { addedAt: 2 })));
        await changeCraftTargets('c1', moveTarget('b', -1));

        expect(ids(await loadCraftTargets('c1'))).toEqual(['b', 'a']);
        expect(ids(await loadCraftTargets('c2'))).toEqual([]);
    });

    it('keeps the restored start of a "more" target that never changed over one the gist lowered', () => {
        const backup = record(addTarget(target('a', { mode: 'more', start: 5 })));
        const gist = record(addTarget(target('a', { mode: 'more', start: 5 })));
        lowerStart('a', 0, undefined)(gist);

        vi.advanceTimersByTime(1000);
        const restored = restampRestoredRecord('craftPlannerTargets_c1', backup);

        expect(mergeCraftTargets(restored, gist).targets.a.start).toBe(5);
    });

    it('keeps a restored target over the gist that removed it, and can remove it again', () => {
        const backup = record(addTarget(target('a')));
        const gist = record(addTarget(target('a')), removeTarget('a'));

        vi.advanceTimersByTime(1000);
        const restored = restampRestoredRecord('craftPlannerTargets_c1', backup);
        const merged = mergeCraftTargets(restored, gist);
        expect(ids(merged)).toEqual(['a']);

        removeTarget('a')(merged);
        expect(ids(mergeCraftTargets(merged, restored))).toEqual([]);
    });

    const fresh = (id, start) => target(id, { mode: 'more', start, madeAt: 1 });

    it('counts another "more" of the item from the copies that finished one, and from a lower count seen', () => {
        const list = record(addTarget(fresh('a', 5)), addTarget(fresh('b', 5)));
        markDone('a', 15)(list);
        expect(list.targets.b.start).toBe(15);
        // Removing the finished one changes nothing for the other
        removeTarget('a')(list);
        expect(list.targets.b.start).toBe(15);

        const before = structuredClone(list);
        vi.advanceTimersByTime(10);
        lowerStart('b', 6, list.targets.b.startAt)(list);
        expect(list.targets.b.start).toBe(6);
        expect(mergeCraftTargets(before, list).targets.b.start).toBe(6);
        expect(mergeCraftTargets(list, before).targets.b.start).toBe(6);
    });

    it('uploads the readable side over a damaged one, and a pull leaves the damaged one', () => {
        const good = record(addTarget(target('a')));
        const { merge, foldPull } = mergeForKey('settings', 'craftPlannerTargets_c1');

        expect(ids(merge('garbage', good))).toEqual(['a']);
        expect(ids(merge(good, 'garbage'))).toEqual(['a']);
        expect(foldPull('garbage', good)).toBe('garbage');
    });

    it('writes nothing over a record it cannot read', async () => {
        game.stored.set('craftPlannerTargets_c1', 'garbage');

        expect(await changeCraftTargets('c1', addTarget(target('a')))).toBeNull();
        expect(await loadCraftTargets('c1')).toBeNull();
        expect(game.stored.get('craftPlannerTargets_c1')).toBe('garbage');
    });
});

describe('the window', () => {
    const addItem = (name) => {
        const search = document.querySelector('[data-panel-control="craft-search"]');
        search.value = name;
        search.dispatchEvent(new Event('input'));
        press('Add');
    };
    const save = (...list) => game.stored.set('craftPlannerTargets_c1', record(...list.map(addTarget)));

    it.each([
        ['nothing saved', () => {}, 'No targets yet.'],
        ['an unreadable record', () => (game.unreadable = true), 'could not be read'],
        ['nothing left to do', () => save(target('a')), 'Nothing to gather or craft'],
        [
            'only done targets',
            () => {
                save(target('a'));
                game.plan = () => ({ ...emptyPlan(), targets: [{ index: 0, done: true }] });
            },
            'All targets are done.',
        ],
        [
            'a game that is not loaded',
            () => {
                save(target('a'));
                game.plan = () => ({ ...emptyPlan(), ready: false });
            },
            'Waiting for game data',
        ],
        [
            'an unknown target',
            () => {
                save(target('a'));
                game.plan = () => ({ ...emptyPlan(), unknown: [{ index: 0, reason: 'unknown item' }] });
            },
            'Unknown: unknown item',
        ],
    ])('says so for %s', async (_case, set, text) => {
        set();

        await open();

        expect(body()).toContain(text);
    });

    it('lists what to gather, craft and obtain, and Go opens the action', async () => {
        save(target('a'));
        game.plan = () => ({
            ...emptyPlan(),
            gather: [row({ actionHrid: '/actions/woodcutting/tree', level: null, seconds: 4200, coming: 40 })],
            steps: [
                {
                    itemHrid: '/items/lumber',
                    actionHrid: '/actions/crafting/lumber',
                    crafts: 75,
                    output: 75,
                    startable: 0,
                    queueable: 0,
                    level: { skillHrid: '/skills/crafting', level: 25 },
                },
            ],
            other: [row({ itemHrid: '/items/coin', sources: [], sourceUnknown: false })],
        });

        await open();
        press('Go');

        const text = (section) => document.querySelector(`[data-craft-section^="${section}"]`).textContent;
        expect(text('GATHER')).toContain('4 / 10');
        expect(text('GATHER')).toContain('+40 queued · 1h 10m');
        expect(text('CRAFT')).toContain('needs Crafting 25');
        expect(text('ALSO')).toContain('Coin4 / 10');
        expect(game.opened).toEqual(['/actions/woodcutting/tree']);
    });

    it('goes under the action window a Go opens over it, and comes back when it closes', async () => {
        save(target('a'));
        game.plan = () => ({ ...emptyPlan(), gather: [row({ actionHrid: '/actions/woodcutting/tree' })] });
        const covering = { top: 0, bottom: 500, left: 0, right: 500, width: 500, height: 500 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(covering);
        await open();
        const node = craftPlanner.panel.panel;
        const at = [node.style.left, node.style.top];

        press('Go');
        document.body.insertAdjacentHTML(
            'beforeend',
            '<div class="Modal_modal__a"><div class="SkillActionDetail_skillActionDetail__a"></div></div>'
        );
        await vi.advanceTimersByTimeAsync(400);
        expect(node.style.zIndex).toBe('10');

        document.querySelector('[class*="Modal_modal__"]').remove();
        await vi.advanceTimersByTimeAsync(400);
        expect(Number(node.style.zIndex)).toBeGreaterThan(100);
        expect([node.style.left, node.style.top]).toEqual(at);
        vi.restoreAllMocks();
    });

    it('adds a picked item, and keeps it on screen when the save fails', async () => {
        await open();
        const search = document.querySelector('[data-panel-control="craft-search"]');
        search.value = 'lum';
        search.dispatchEvent(new Event('input'));
        press('Lumber');
        game.failWrites = true;
        press('Add');
        await settle();

        expect(body()).toContain('1.Lumber, 1 more (not saved)');

        game.failWrites = false;
        document.querySelector('[data-craft-target] button[title="Remove"]').click();
        expect(body()).toContain('No targets yet.');
    });

    it.each([
        ['part of one name', 'lum', 'Lumber, 1 more'],
        ['part of several names', 'l', 'Pick an item from the list.'],
    ])('takes on Enter %s only when it can mean one item', async (_case, typed, expected) => {
        await open();
        const search = document.querySelector('[data-panel-control="craft-search"]');
        search.value = typed;
        search.dispatchEvent(new Event('input'));
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        await settle();

        expect(body()).toContain(expected);
    });

    it('shows on a craft row what is already queued', async () => {
        save(target('a'));
        const step = { itemHrid: '/items/lumber', actionHrid: '/actions/crafting/lumber', crafts: 2, output: 2 };
        game.plan = () => ({ ...emptyPlan(), steps: [{ ...step, coming: 3, collect: 1, startable: 2 }] });

        await open();

        expect(body()).toContain('+2 queued · +1 to collect · can start');
    });

    it('rebuilds the lists on a bag change at most every two seconds, leaving the typed search', async () => {
        save(target('a'));
        const build = vi.fn(emptyPlan);
        game.plan = build;
        await open();
        const search = document.querySelector('[data-panel-control="craft-search"]');
        search.value = 'lu';
        build.mockClear();

        game.handlers.get('items_updated')();
        await vi.advanceTimersByTimeAsync(1900);
        expect(build).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);

        expect(build).toHaveBeenCalledTimes(1);
        expect(search.isConnected && search.value).toBe('lu');

        craftPlanner.panel.hide();
        game.handlers.get('actions_updated')();
        await vi.advanceTimersByTimeAsync(5000);
        expect(build).toHaveBeenCalledTimes(1);
    });

    it('shows a target another tab or a pull wrote', async () => {
        await open();
        save(target('a'));

        game.onWrite({ storeName: 'settings', keys: ['craftPlannerTargets_c1'], origin: 'remote' });
        await settle();

        expect(body()).toContain('1.Log, 5 more');
    });

    it('keeps a failed target through another save and a character switch', async () => {
        await open();
        game.failWrites = true;
        addItem('Lumber');
        game.character = 'c2';
        craftPlanner.panel.render();
        await settle();
        game.character = 'c1';
        game.failWrites = false;
        craftPlanner.panel.render();
        await settle();
        expect(body()).toContain('Lumber, 1 more (not saved)');

        addItem('Log');
        await settle();
        expect(body()).toContain('Lumber, 1 more');
        expect(body()).toContain('Log, 1 more');
        expect(body()).not.toContain('(not saved)');
    });

    it('reads again after a write that lands during the first load', async () => {
        let release;
        game.holdRead = new Promise((resolve) => (release = resolve));
        craftPlanner.initialize();
        craftPlanner.panel.show();
        save(target('a'));
        game.onWrite({ storeName: 'settings', keys: ['craftPlannerTargets_c1'], origin: 'remote' });
        game.holdRead = null;
        release();
        await settle();

        expect(body()).toContain('1.Log, 5 more');
    });

    it.each([
        [
            'a hidden tab',
            () => Object.defineProperty(document, 'hidden', { configurable: true, value: true }),
            () => {
                delete document.hidden;
                document.dispatchEvent(new Event('visibilitychange'));
            },
        ],
        [
            'a press on it',
            () =>
                document
                    .querySelector('[data-craft-target]')
                    .dispatchEvent(new Event('pointerdown', { bubbles: true })),
            () => document.dispatchEvent(new Event('pointerup')),
        ],
    ])('leaves the list alone during %s', async (_case, begin, end) => {
        save(target('a'));
        await open();
        begin();
        save(target('a'), target('b', { itemHrid: '/items/lumber', addedAt: 2 }));
        game.onWrite({ storeName: 'settings', keys: ['craftPlannerTargets_c1'], origin: 'remote' });
        await settle();
        expect(body()).not.toContain('Lumber');

        end();
        await settle();
        expect(body()).toContain('2.Lumber, 5 more');
    });

    it('adds "more" from what is held, or "have", and remembers the pick', async () => {
        await open();
        addItem('Log');
        await settle();
        document.querySelector('[data-panel-control="craft-mode-have"]').click();
        addItem('Lumber');
        await settle();

        const [first, second] = shownTargets(game.stored.get('craftPlannerTargets_c1'));
        expect(first).toMatchObject({ mode: 'more', start: 7 });
        expect(second).toMatchObject({ mode: 'have' });
        expect(second.start).toBeUndefined();
        expect(body()).toContain('1.Log, 1 more');
        expect(body()).toContain('2.Lumber, have 1');
        const pressed = document.querySelector('[data-panel-control="craft-mode-have"]').getAttribute('aria-pressed');
        expect(pressed).toBe('true');
    });

    it('does not add "more" before the bag is loaded', async () => {
        await open();
        game.inventory = null;
        addItem('Log');

        expect(body()).toContain('Your bag is not loaded yet.');
        expect(game.writes).toBe(0);
    });

    it('saves a met "more" target once and shows it checked', async () => {
        save(target('a', { mode: 'more', start: 7, madeAt: 1 }));
        game.plan = () => ({ ...emptyPlan(), targets: [{ index: 0, done: true, covered: true, reached: 12 }] });

        await open();
        await vi.advanceTimersByTimeAsync(5000);
        game.handlers.get('items_updated')();
        await vi.advanceTimersByTimeAsync(5000);

        expect(body()).toContain('✓ Log, 5 more');
        expect(game.stored.get('craftPlannerTargets_c1').targets.a.reached).toBe(12);
        expect(game.writes).toBe(1);
    });

    it('saves a lower start once, and counts worn copies when adding', async () => {
        save(target('a', { mode: 'more', start: 30, madeAt: 1 }));
        game.plan = () => ({ ...emptyPlan(), targets: [{ index: 0, done: false, covered: false, lower: 6 }] });
        game.inventory.push({ itemHrid: '/items/log', count: 1, itemLocationHrid: '/item_locations/pouch' });

        await open();
        await vi.advanceTimersByTimeAsync(5000);

        expect(game.stored.get('craftPlannerTargets_c1').targets.a.start).toBe(6);
        expect(game.writes).toBe(1);

        addItem('Log');
        await settle();
        const added = shownTargets(game.stored.get('craftPlannerTargets_c1'))[1];
        expect(added.start).toBe(8);
    });

    /** A "more" target over a count of which `held` are left, one fewer at each bag change when `every` is set */
    let held;
    const falling = ({ every = false } = {}) => {
        held = 4999;
        save(target('a', { mode: 'more', start: 5000, madeAt: 1 }));
        game.plan = (list) => {
            const lower = list[0].start > held ? held : undefined;
            if (every) held -= 1;
            return { ...emptyPlan(), targets: [{ index: 0, done: false, covered: false, lower }] };
        };
    };
    const savedStart = () => game.stored.get('craftPlannerTargets_c1').targets.a.start;
    const change = async () => {
        game.handlers.get('items_updated')();
        await vi.advanceTimersByTimeAsync(2000);
    };

    it('saves a steadily falling count at most once a minute, and the rest on close', async () => {
        falling({ every: true });
        await open();
        for (let i = 0; i < 1800; i++) await change();

        expect(game.writes).toBeLessThanOrEqual(61);
        const before = savedStart();
        craftPlanner.panel.hide();
        await settle();

        expect(savedStart()).toBeLessThanOrEqual(5000 - 1801);
        expect(savedStart()).toBeLessThanOrEqual(before);
    });

    it.each([
        [
            'a hidden tab',
            () => {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true });
                document.dispatchEvent(new Event('visibilitychange'));
            },
        ],
        ['the feature going off', () => craftPlanner.disable()],
        ['a character switch', () => game.handlers.get('character_switching')()],
        ['the page closing', () => game.teardown.forEach((listener) => listener())],
    ])('saves a waiting lower start on %s', async (_case, leave) => {
        falling();
        await open();
        expect(savedStart()).toBe(4999);
        held = 4998;
        await change();
        expect(savedStart()).toBe(4999);

        leave();
        await settle();

        expect(savedStart()).toBe(4998);
    });

    it('says what is to collect and what an endless action uses', async () => {
        save(target('a'));
        game.plan = () => ({
            ...emptyPlan(),
            gather: [row({ coming: 7, collect: 5, endlessUse: true, level: null, seconds: 60 })],
            behind: ['/actions/crafting/lumber'],
        });

        await open();

        expect(body()).toContain('+2 queued · +5 to collect · an endless action uses this');
        expect(body()).toContain('Behind an endless action, so not counted: /actions/crafting/lumber.');
    });

    const BLUE = '/items/blue_guild_credit';
    const stored = () => Object.values(game.stored.get('craftPlannerTargets_c1')?.targets || {});
    const shrinePlan = (targets) => ({
        ...emptyPlan(),
        targets: targets.map((entry, index) => ({
            index,
            done: false,
            covered: false,
            shrine: {
                colors: [
                    { creditHrid: BLUE, owed: 10, pick: entry.pays[BLUE] || null, item: entry.pays[BLUE] || null },
                ],
            },
        })),
    });
    const chooseShrine = () => {
        const kind = document.querySelector('[data-panel-control="craft-kind"]');
        kind.value = 'shrine';
        kind.dispatchEvent(new Event('change'));
    };

    it('adds a shrine from the form, asks what pays and saves the pick', async () => {
        game.plan = shrinePlan;
        await open();
        chooseShrine();
        press('Add');
        await settle();

        expect(body()).toContain('Tempo (skilling), level 0 to 1');
        expect(body()).toContain('Pick what pays for Blue');
        expect(body()).not.toContain('Nothing to gather or craft');

        const select = document.querySelector('[data-craft-target] select');
        expect([...select.options].map((entry) => entry.textContent)).toContain('Silk x40');
        select.value = '/items/silk';
        select.dispatchEvent(new Event('change'));
        await settle();

        expect(stored()[0]).toMatchObject({ type: 'shrine', targetLevel: 1, pays: { [BLUE]: '/items/silk' } });
        expect(body()).not.toContain('Pick what pays');
    });

    it('a "Plan" press adds a shrine once, with the tokens the shrine plan ticked', async () => {
        game.plan = shrinePlan;
        window.Toolasha = { Guild: { shrinePlanner: { tokenPicks: async (colors) => colors } } };
        await open();

        craftPlannerHandoff.plan('/guild_buffs/tempo_skilling', 1);
        craftPlannerHandoff.plan('/guild_buffs/tempo_skilling', 1);
        await settle();

        expect(stored()).toHaveLength(1);
        expect(stored()[0].pays).toEqual({ [BLUE]: 'tokens' });
        delete window.Toolasha;
    });

    it('leaves nothing for the next press to lose after a pick', async () => {
        game.plan = shrinePlan;
        await open();
        chooseShrine();
        press('Add');
        await settle();
        const select = document.querySelector('[data-craft-target] select');
        select.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        expect(craftPlanner.pressing).toBe(false);

        select.focus();
        select.value = '/items/silk';
        select.dispatchEvent(new Event('change'));
        expect(document.activeElement).not.toBe(select);
        await settle();

        // A press elsewhere that takes the focus off the list keeps its button until it ends
        const list = document.querySelector('[data-craft-target] select');
        list.focus();
        craftPlanner.stale = true;
        const remove = document.querySelector('[data-craft-target] button[title="Remove"]');
        remove.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        list.blur();
        await vi.advanceTimersByTimeAsync(5000);
        expect(remove.isConnected).toBe(true);
    });

    it('saves a shrine target for the character of the press after a switch', async () => {
        let answer;
        window.Toolasha = {
            Guild: { shrinePlanner: { tokenPicks: () => new Promise((resolve) => (answer = resolve)) } },
        };
        game.plan = shrinePlan;
        game.pays = { [BLUE]: '/items/silk' };
        await open();
        chooseShrine();
        press('Add');
        await settle();

        game.character = 'c2';
        craftPlanner.panel.render();
        await settle();
        answer([BLUE]);
        await settle();

        // The other character's ticks are not this one's
        expect(stored()[0].pays).toEqual({ [BLUE]: '/items/silk' });
        expect(game.stored.has('craftPlannerTargets_c2')).toBe(false);
        game.pays = {};
        delete window.Toolasha;
    });

    it.each([
        [
            'the form',
            () => {
                chooseShrine();
                press('Add');
            },
        ],
        ['a "Plan" press', () => craftPlannerHandoff.plan('/guild_buffs/tempo_skilling', 1)],
    ])('keeps a shrine target from %s whose picks cannot be worked out', async (_case, add) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        game.payError = true;
        game.plan = shrinePlan;
        await open();
        add();
        await settle();

        expect(stored()[0]).toMatchObject({ type: 'shrine', pays: {} });
        game.payError = false;
    });

    it.each([
        ['no guild', () => (game.characterData = { guild: null }), 'You are not in a guild.'],
        ['buff levels not sent', () => (game.buffsKnown = false), 'Guild data is not loaded yet.'],
        ['the top level', () => (game.buffLevel = 1), 'is already at its top level.'],
    ])('refuses a shrine target with %s', async (_case, set, text) => {
        set();
        await open();
        chooseShrine();
        press('Add');
        await settle();

        expect(body()).toContain(text);
        expect(stored()).toEqual([]);
        Object.assign(game, { characterData: { guild: { id: 1 } }, buffsKnown: true, buffLevel: 0 });
    });

    const amountField = () => document.querySelector('[data-craft-amount]');
    const type = (value, key = 'Enter') => {
        const input = amountField();
        input.focus();
        input.value = value;
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    };
    const garden = { id: 'h', type: 'house', roomHrid: '/house_rooms/garden', targetLevel: 1, addedAt: 1 };
    const item = target('a', { mode: 'more', start: 2 });

    it.each([
        ['a new count', [item], '15', 'Enter', 15, ''],
        ['Escape', [item], '15', 'Escape', 5, ''],
        ['nothing typed', [item], '', 'Enter', 5, 'at least 1'],
        ['zero', [item], '0', 'Enter', 5, 'at least 1'],
        ['a negative', [item], '-3', 'Enter', 5, 'at least 1'],
        ['a fraction', [item], '1.5', 'Enter', 5, 'at least 1'],
        ['an unsafe integer', [item], '9007199254740993', 'Enter', 5, 'at least 1'],
        ['a level over the top', [garden], '3', 'Enter', 1, 'Enter a level from 1 to 2.'],
        ['a level another row has', [garden, { ...garden, id: 'i', targetLevel: 2 }], '2', 'Enter', 1, 'Another row'],
    ])('edits a row number: %s', async (_case, saved, value, key, kept, problem) => {
        save(...saved);
        await open();

        type(value, key);
        await settle();

        const [first] = stored();
        expect(first.count ?? first.targetLevel).toBe(kept);
        expect(first.start).toBe(saved[0].start);
        expect(amountField().value).toBe(String(kept));
        expect(game.writes).toBe(kept === (saved[0].count ?? saved[0].targetLevel) ? 0 : 1);
        if (problem) expect(body()).toContain(problem);
    });

    it('keeps the number box as wide as its digits', async () => {
        save(target('a', { mode: 'have', count: 470000 }));
        await open();
        expect(amountField().style.width).toContain('6ch');

        amountField().value = '47000000';
        amountField().dispatchEvent(new Event('input', { bubbles: true }));
        expect(amountField().style.width).toContain('8ch');
    });

    it('saves a typed number when the title bar is pressed, which keeps the focus', async () => {
        save(item);
        await open();
        const input = amountField();
        input.focus();
        input.value = '15';

        // The header starts a drag, so the browser leaves the focus where it was
        const title = [...craftPlanner.panel.panel.querySelectorAll('*')].find(
            (node) => !node.children.length && node.textContent === 'Craft Planner'
        );
        title.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
        await settle();

        expect(stored()[0].count).toBe(15);
    });

    it('leaves a number being typed through a bag change and another save, then saves it', async () => {
        save(item, target('b', { itemHrid: '/items/lumber', addedAt: 2 }));
        await open();
        const input = amountField();
        input.focus();
        input.value = '1';

        game.handlers.get('items_updated')();
        await craftPlanner._change(setPaused('b', true));
        await vi.advanceTimersByTimeAsync(5000);

        expect(input.isConnected && document.activeElement === input).toBe(true);
        expect(input.value).toBe('1');
        expect(stored()[0].count).toBe(5);

        input.value = '12';
        input.blur();
        await vi.advanceTimersByTimeAsync(5000);
        expect(stored()[0].count).toBe(12);
        expect(body()).toContain('Lumber, 5 more · paused');
    });

    it('pauses a row by its tick, and says when all are', async () => {
        save(item);
        await open();

        document.querySelector('[data-craft-target] input[type="checkbox"]').click();
        await settle();

        expect(stored()[0].pause.on).toBe(true);
        expect(body()).toContain('Log, 5 more · paused');
        expect(body()).toContain('All targets are paused.');
        expect(body()).not.toContain('Nothing to gather');

        document.querySelector('[data-craft-target] input[type="checkbox"]').click();
        await settle();
        expect(stored()[0]).toMatchObject({ start: 2, pause: { on: false } });
    });

    it('totals the time left and names what it leaves out', async () => {
        save(target('a'));
        game.plan = () => ({
            ...emptyPlan(),
            time: {
                gather: 84720.4,
                craft: 16200,
                uncounted: ['/items/log', '/items/coin', '/items/silk', '/items/lumber'],
                queued: true,
            },
        });

        await open();

        expect(body()).toContain('TIME LEFT: 1 day 4h + what is queued');
        expect(body()).toContain('gather 23h 32m · craft 4h 30m');
        expect(body()).toContain('not counted: Log, Coin, Silk, +1 more');
    });

    it.each([
        ['everything queued', []],
        ['only what cannot be timed', ['/items/coin']],
    ])('still says what is queued takes time, with %s', async (_case, uncounted) => {
        save(target('a'));
        game.plan = () => ({ ...emptyPlan(), time: { gather: null, craft: null, uncounted, queued: true } });

        await open();

        expect(body()).toContain('TIME LEFT: only what is queued');
    });

    it('lets no wheel step a number that has the focus', async () => {
        save(item);
        await open();
        const input = amountField();
        input.focus();

        const wheel = new Event('wheel', { bubbles: true, cancelable: true });
        input.dispatchEvent(wheel);

        // Read-only while the event runs, which keeps the step off and leaves the scroll
        expect([input.readOnly, wheel.defaultPrevented]).toEqual([true, false]);
        await settle();
        expect(input.readOnly).toBe(false);
    });

    it('never shows one character the targets of another', async () => {
        game.stored.set('craftPlannerTargets_c1', record(addTarget(target('a'))));
        await open();
        expect(body()).toContain('Log, 5 more');

        game.character = 'c2';
        craftPlanner.panel.render();
        await settle();

        expect(body()).not.toContain('Log, 5 more');
        expect(body()).toContain('No targets yet.');
    });
});

describe('Best zone on a missing material', () => {
    afterEach(() => delete window.Toolasha);

    it('is offered for a short combat drop only, and asks for the missing amount', async () => {
        const openBestZone = vi.fn();
        window.Toolasha = { Sim: { combatSimUI: { openBestZone } } };
        game.stored.set('craftPlannerTargets_c1', record(addTarget(target('a'))));
        game.plan = () => ({
            ...emptyPlan(),
            other: [row({ sources: [] }), row({ itemHrid: '/items/lumber', sources: [] })],
        });
        await open();

        const offered = [...document.querySelectorAll('button')].filter((node) => node.textContent === 'Best zone');
        expect(offered).toHaveLength(1);
        offered[0].click();
        expect(openBestZone).toHaveBeenCalledWith('/items/log', expect.objectContaining({ need: 6 }));
    });

    it.each([
        { after: 'left open', leave: () => {} },
        { after: 'minimized', leave: () => craftPlanner.panel.minimize() },
        { after: 'closed', leave: () => craftPlanner.panel.hide() },
    ])("makes way for the game's window on Fight, the planner $after", async ({ after, leave }) => {
        const box = new BestZoneBox({
            cancelBestZone: () => {},
            runBestZone: async () => ({
                status: 'done',
                rows: [{ zone: { zoneHrid: '/actions/combat/a', difficultyTier: 0, name: 'A' }, itemsPerHour: 5 }],
                gear: { id: '7', name: 'Tank' },
                defaultLoadout: null,
                loadouts: [],
                hours: 10,
            }),
        });
        window.Toolasha = {
            Sim: { combatSimUI: { openBestZone: (hrid, o) => box.open(hrid, o.need, o.onFight) } },
        };
        game.stored.set('craftPlannerTargets_c1', record(addTarget(target('a'))));
        game.plan = () => ({ ...emptyPlan(), other: [row({ sources: [] })] });
        await open();
        const rect = vi
            .spyOn(Element.prototype, 'getBoundingClientRect')
            .mockReturnValue({ left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500 });
        press('Best zone');
        await settle();
        leave();
        const modal = document.createElement('div');
        modal.className = 'Modal_modal__x';
        modal.innerHTML = '<div class="SkillActionDetail_skillActionDetail__x"></div>';
        document.body.appendChild(modal);

        document.querySelector('[data-best-zone="fight"]').click();
        await settle();
        rect.mockRestore();

        expect(document.getElementById('toolasha-best-zone')).toBeNull();
        expect(document.body.textContent).toContain('Pick loadout "Tank"');
        if (after !== 'closed') expect(craftPlanner.panel.panel.style.zIndex).toBe('10');
    });
});
