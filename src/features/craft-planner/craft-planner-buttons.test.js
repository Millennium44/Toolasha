/** @vitest-environment happy-dom */
/** The "Plan" buttons on the game's pages, through the real window */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({ stored: new Map(), room: null, level: 1, events: new Map(), done: false, reads: 0 }));

const GAME = {
    itemDetailMap: { '/items/lumber': { name: 'Lumber' }, '/items/bench': { name: 'Bench' } },
    actionDetailMap: {
        '/actions/crafting/lumber': {
            name: 'Lumber',
            type: '/action_types/crafting',
            outputItems: [{ itemHrid: '/items/lumber', count: 1 }],
        },
        '/actions/crafting/bench': {
            name: 'Bench',
            type: '/action_types/crafting',
            outputItems: [{ itemHrid: '/items/bench', count: 5 }],
        },
    },
    houseRoomDetailMap: {
        '/house_rooms/shed': { name: 'Shed', upgradeCostsMap: { 1: [], 2: [], 3: [] } },
        '/house_rooms/garden': { name: 'Garden', upgradeCostsMap: { 1: [], 2: [] } },
    },
    skillDetailMap: {},
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'c1',
        getInitClientData: () => GAME,
        getInventory: () => [{ itemHrid: '/items/lumber', count: 7, enhancementLevel: 0 }],
        getActionDetails: (hrid) => GAME.actionDetailMap[hrid],
        getHouseRoomLevel: () => game.level,
        getBuffStateVersion: () => 1,
        on: (event, handler) => game.events.set(event, handler),
        off: (event) => game.events.delete(event),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_key, _store, fallback = null) => fallback,
        setJSON: async () => true,
        tryGet: async (key) => ({ found: game.stored.has(key), value: structuredClone(game.stored.get(key)) }),
        update: async (key, mutate) => {
            const next = mutate(structuredClone(game.stored.get(key)));
            if (next !== undefined) game.stored.set(key, next);
            return { written: true };
        },
        onWrite: () => () => {},
        onBeforeTeardown: () => () => {},
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => null } }));
vi.mock('../../utils/react-click.js', () => ({
    // The House panel's own state names the room, above the header
    fiberFor: () => {
        game.reads += 1;
        return game.room ? { return: { stateNode: { state: { selectedHouseRoomHrid: game.room } } } } : null;
    },
}));
vi.mock('./craft-plan.js', () => ({
    // `done`: every saved target is met, though not marked yet
    queueBlockerLine: () => '',
    buildCraftPlan: (list) => ({
        ready: true,
        targets: game.done ? list.map((_target, index) => ({ index, done: true })) : [],
        gather: [],
        steps: [],
        other: [],
        unknown: [],
        endless: [],
    }),
}));

const { default: craftPlanner } = await import('./craft-planner-ui.js');
const { addTarget, mergeCraftTargets, shownTargets } = await import('./craft-targets-store.js');

const settle = () => vi.advanceTimersByTimeAsync(100);
const targets = () => shownTargets(game.stored.get('craftPlannerTargets_c1'));
const plan = () => document.querySelector('[data-craft-plan]');

const actionPage = (title, count) => {
    document.body.innerHTML =
        '<div class="SkillActionDetail_skillActionDetail"><div class="SkillActionDetail_name"></div>' +
        '<div class="SkillActionDetail_maxActionCountInput"><input></div></div>';
    document.querySelector('[class*="name"]').textContent = title;
    document.querySelector('input').value = count;
};
const houseWindow = (name, costs = true) => {
    document.body.innerHTML =
        '<div class="HousePanel_modalContent"><div class="HousePanel_header"></div>' +
        `${costs ? '<div class="HousePanel_costs"></div>' : ''}</div>`;
    document.querySelector('[class*="HousePanel_header"]').textContent = name;
};

beforeEach(() => {
    vi.useFakeTimers();
    game.stored.clear();
    game.room = null;
    game.level = 1;
    game.done = false;
});
afterEach(() => {
    craftPlanner.disable();
    document.body.replaceChildren();
    vi.useRealTimers();
});

describe('the production page button', () => {
    it.each([
        ['a typed count', 'Lumber', '10', 'Plan 10 more', { itemHrid: '/items/lumber', count: 10, start: 7 }],
        ['an endless count', 'Lumber', '∞', 'Plan 1 more', { itemHrid: '/items/lumber', count: 1, start: 7 }],
        ['five a craft', 'Bench', '3', 'Plan 15 more', { itemHrid: '/items/bench', count: 15, start: 0 }],
    ])('adds what %s makes, once', async (_case, title, count, label, added) => {
        actionPage(title, count);
        craftPlanner.initialize();
        expect(plan().textContent).toBe(label);

        plan().click();
        plan().click();
        await settle();
        plan().click();
        await settle();

        expect(targets()).toHaveLength(1);
        expect(targets()[0]).toMatchObject({ type: 'item', mode: 'more', ...added });
        expect(craftPlanner.panel.isOpen()).toBe(true);
        expect(document.querySelector(`[data-craft-target="${targets()[0].id}"]`).getAttribute('style')).toContain(
            'outline'
        );
    });

    it('goes back under the count box when sections are drawn above it', async () => {
        actionPage('Lumber', '2');
        craftPlanner.initialize();
        const box = document.querySelector('[class*="maxActionCountInput"]');
        // What the quick input buttons do when they draw after the button
        box.insertAdjacentHTML(
            'afterend',
            '<div class="mwi-quick-input-rows"></div><div class="mwi-collapsible-section"></div>'
        );
        await settle();

        expect(box.nextElementSibling).toBe(plan());
    });

    it('plans what a reused panel shows at the press, and goes with the setting', async () => {
        actionPage('Lumber', '2');
        craftPlanner.initialize();
        document.querySelector('[class*="name"]').textContent = 'Bench';
        plan().click();
        await settle();

        expect(targets()[0]).toMatchObject({ itemHrid: '/items/bench', count: 10 });
        craftPlanner.disable();
        expect(plan()).toBeNull();
    });
});

describe('a press on what is saved already', () => {
    const saved = () => {
        const next = mergeCraftTargets(null, null);
        addTarget({ id: 'a', type: 'item', itemHrid: '/items/lumber', count: 3, mode: 'more', start: 7, addedAt: 1 })(
            next
        );
        game.stored.set('craftPlannerTargets_c1', next);
        actionPage('Lumber', '10');
        craftPlanner.initialize();
    };
    const note = () => document.querySelector('[data-craft-notice]')?.textContent;

    it('adds again when the saved "more" is met and not yet marked', async () => {
        game.done = true;
        saved();
        plan().click();
        await settle();

        expect(targets().map((target) => target.count)).toEqual([3, 10]);
    });

    it('says an open one is planned, until the next press in the window', async () => {
        saved();
        plan().click();
        await settle();

        expect(targets()).toHaveLength(1);
        expect(note()).toBe('Already planned: Lumber, 3 more. To change it, remove it and add it again.');
        craftPlanner.panel.panel.querySelector('[data-craft-target]').click();
        expect(note()).toBeUndefined();
    });
});

describe('the house room button', () => {
    it('adds the next level of the room the panel has open, once, by its state not its header', async () => {
        houseWindow('translated');
        game.room = '/house_rooms/shed';
        craftPlanner.initialize();
        expect(plan().textContent).toBe('Plan level 2');

        plan().click();
        await settle();
        plan().click();
        await settle();

        expect(targets()).toHaveLength(1);
        expect(targets()[0]).toMatchObject({ type: 'house', roomHrid: '/house_rooms/shed', targetLevel: 2 });
    });

    it('reads a window that names no room once, not on every change in it', async () => {
        houseWindow('translated');
        craftPlanner.initialize();
        const before = game.reads;
        document.querySelector('[class*="HousePanel_costs"]').append('1');
        await settle();

        expect(game.reads).toBe(before);
    });

    it.each([
        ['the top level', 'Garden', true, 2],
        ['the House Buffs dialog', 'Shed', false, 1],
    ])('is absent at %s', (_case, name, costs, level) => {
        game.level = level;
        houseWindow(name, costs);
        craftPlanner.initialize();

        expect(plan()).toBeNull();
    });
});
