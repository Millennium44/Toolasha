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
}));

vi.mock('../../core/data-manager.js', () => {
    const items = {
        '/items/log': { name: 'Log' },
        '/items/lumber': { name: 'Lumber' },
        '/items/coin': { name: 'Coin' },
    };
    return {
        default: {
            getCurrentCharacterId: () => game.character,
            getInitClientData: () => ({
                itemDetailMap: items,
                actionDetailMap: {},
                skillDetailMap: { '/skills/crafting': { name: 'Crafting' } },
                houseRoomDetailMap: { '/house_rooms/garden': { name: 'Garden', upgradeCostsMap: { 1: [], 2: [] } } },
            }),
            getHouseRoomLevel: () => 0,
            getBuffStateVersion: () => 1,
            on: (event, handler) => game.handlers.set(event, handler),
            off: (event) => game.handlers.delete(event),
        },
    };
});
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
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
            const next = mutate(structuredClone(game.stored.get(key)));
            if (next !== undefined) game.stored.set(key, structuredClone(next));
            return { written: next !== undefined };
        },
        onWrite: (listener) => {
            game.onWrite = listener;
            return () => (game.onWrite = null);
        },
        onBeforeTeardown: () => () => {},
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => null } }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: (hrid) => game.opened.push(hrid) > 0,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    ensureReservationsLoaded: async () => {},
    onReservationsChanged: () => () => {},
}));
vi.mock('./craft-plan.js', () => ({ buildCraftPlan: (targets) => game.plan(targets) }));

const { default: craftPlanner } = await import('./craft-planner-ui.js');
const { addTarget, changeCraftTargets, loadCraftTargets, mergeCraftTargets, moveTarget, removeTarget, shownTargets } =
    await import('./craft-targets-store.js');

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

const body = () => document.body.textContent;
const settle = () => vi.advanceTimersByTimeAsync(0);
const press = (label) => [...document.querySelectorAll('button')].find((node) => node.textContent === label).click();
async function open() {
    craftPlanner.initialize();
    craftPlanner.panel.show();
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(game, { character: 'c1', unreadable: false, failWrites: false, opened: [] });
    game.stored.clear();
    game.plan = () => emptyPlan();
});
afterEach(() => {
    craftPlanner.disable();
    craftPlanner.unsavedBy.clear();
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
            addTarget(target('c', { addedAt: 3, type: 'shrine' }))
        );

        const merged = mergeCraftTargets(one, other);

        expect(ids(merged)).toEqual(['b']);
        expect(merged.targets.c.type).toBe('shrine');
        expect(ids(mergeCraftTargets(merged, both))).toEqual(['b']);
        expect(mergeCraftTargets(other, one)).toEqual(merged);
    });

    it('moves a target over what is stored, per character', async () => {
        await changeCraftTargets('c1', addTarget(target('a')), addTarget(target('b', { addedAt: 2 })));
        await changeCraftTargets('c1', moveTarget('b', -1));

        expect(ids(await loadCraftTargets('c1'))).toEqual(['b', 'a']);
        expect(ids(await loadCraftTargets('c2'))).toEqual([]);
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

    it('does not merge over a local record it cannot read', () => {
        expect(mergeCraftTargets('garbage', record(addTarget(target('a'))))).toBe('garbage');
    });

    it('writes nothing over a record it cannot read', async () => {
        game.stored.set('craftPlannerTargets_c1', 'garbage');

        expect(await changeCraftTargets('c1', addTarget(target('a')))).toBeNull();
        expect(await loadCraftTargets('c1')).toBeNull();
        expect(game.stored.get('craftPlannerTargets_c1')).toBe('garbage');
    });
});

describe('the window', () => {
    const save = (...list) => game.stored.set('craftPlannerTargets_c1', record(...list.map(addTarget)));

    it.each([
        ['nothing saved', () => {}, 'No targets yet.'],
        ['an unreadable record', () => (game.unreadable = true), 'could not be read'],
        ['nothing left to do', () => save(target('a')), 'Nothing to gather or craft'],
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

    it('adds a picked item, and keeps it on screen when the save fails', async () => {
        await open();
        const search = document.querySelector('[data-panel-control="craft-search"]');
        search.value = 'lum';
        search.dispatchEvent(new Event('input'));
        press('Lumber');
        game.failWrites = true;
        press('Add');
        await settle();

        expect(body()).toContain('1 Lumber x1 (not saved)');

        game.failWrites = false;
        document.querySelector('[data-craft-target] button[title="Remove"]').click();
        expect(body()).toContain('No targets yet.');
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

        expect(body()).toContain('1 Log x5');
    });

    const addItem = (name) => {
        const search = document.querySelector('[data-panel-control="craft-search"]');
        search.value = name;
        search.dispatchEvent(new Event('input'));
        press('Add');
    };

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
        expect(body()).toContain('Lumber x1 (not saved)');

        addItem('Log');
        await settle();
        expect(body()).toContain('Lumber x1');
        expect(body()).toContain('Log x1');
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

        expect(body()).toContain('1 Log x5');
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
        expect(body()).toContain('2 Lumber x5');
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

    it('never shows one character the targets of another', async () => {
        save(target('a'));
        await open();
        expect(body()).toContain('Log x5');

        game.character = 'c2';
        craftPlanner.panel.render();
        await settle();

        expect(body()).not.toContain('Log x5');
        expect(body()).toContain('No targets yet.');
    });
});
