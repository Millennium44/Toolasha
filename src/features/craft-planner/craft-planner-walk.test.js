/** @vitest-environment happy-dom */
/** The walk button, through the real window, plan and guided walk */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    actions: [],
    stored: new Map(),
    opened: [],
    events: new Map(),
    logs: 16,
    socket: new Map(),
}));

const item = (name) => `/items/${name}`;
const craft = (output, inputs, count = 1) => ({
    type: '/action_types/crafting',
    levelRequirement: { skillHrid: '/skills/crafting', level: 1 },
    inputItems: Object.entries(inputs).map(([name, units]) => ({ itemHrid: item(name), count: units })),
    outputItems: [{ itemHrid: item(output), count }],
    upgradeItemHrid: '',
});
const GAME = {
    itemDetailMap: {
        [item('log')]: { name: 'Log' },
        [item('lumber')]: { name: 'Lumber' },
        [item('bench')]: { name: 'Bench' },
        [item('vise')]: { name: 'Vise' },
    },
    actionDetailMap: {
        '/actions/crafting/lumber': craft('lumber', { log: 2 }),
        '/actions/crafting/bench': craft('bench', { lumber: 4 }),
        '/actions/crafting/vise': { ...craft('vise', { lumber: 1 }), upgradeItemHrid: item('bench') },
        '/actions/woodcutting/tree': {
            name: 'Tree',
            type: '/action_types/woodcutting',
            levelRequirement: { skillHrid: '/skills/woodcutting', level: 1 },
            baseTimeCost: 6e9,
            dropTable: [{ itemHrid: item('log'), dropRate: 1, minCount: 1, maxCount: 1 }],
        },
    },
    houseRoomDetailMap: {},
    skillDetailMap: {},
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: {},
        getCurrentCharacterId: () => 'c1',
        getInitClientData: () => GAME,
        getInventory: () => [{ itemHrid: item('log'), count: game.logs, enhancementLevel: 0 }],
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => GAME.actionDetailMap[hrid],
        getItemDetails: (hrid) => GAME.itemDetailMap[hrid],
        getMarketListings: () => [],
        getHouseRoomLevel: () => 0,
        getBuffStateVersion: () => 1,
        getEquipment: () => new Map(),
        getPersonalBuffFlatBoost: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getCommunityBuffLevel: () => 0,
        getHouseRooms: () => new Map(),
        getActionDrinkSlots: () => [],
        getSkills: () => ['crafting', 'woodcutting'].map((name) => ({ skillHrid: `/skills/${name}`, level: 1 })),
        on: (event, handler) => game.events.set(event, handler),
        off: (event) => game.events.delete(event),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => game.socket.set(type, handler),
        off: (type) => game.socket.delete(type),
        onSocketEvent: () => () => {},
        offSocketEvent: () => {},
    },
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
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: (hrid) => game.opened.push(hrid) > 0,
    navigateToAlchemyItem: () => ({ opened: false }),
}));
vi.mock('./craft-planner-buttons.js', () => ({ startPlanButtons: () => () => {} }));

const { default: craftPlanner } = await import('./craft-planner-ui.js');
const { walkSteps } = await import('./craft-planner-walk.js');
const { default: craftingPlanWalk } = await import('../crafting-plan/crafting-plan-walk.js');
const { addTarget, mergeCraftTargets } = await import('./craft-targets-store.js');

const button = (start) => [...document.querySelectorAll('button')].find((node) => node.textContent.startsWith(start));
const strip = () =>
    document.getElementById('mwi-crafting-walk-strip')?.querySelector('[data-role="label"]').textContent;
const press = (label) => button(label).click();
const settle = () => vi.advanceTimersByTimeAsync(0);

/** The player's press on the game's own button: the row lands, data-manager first */
async function queue(actionHrid, maxCount) {
    const row = { id: game.actions.length + 1, ordinal: game.actions.length, actionHrid };
    Object.assign(row, { hasMaxCount: maxCount !== null, maxCount: maxCount ?? 0, currentCount: 0 });
    game.actions.push(row);
    game.events.get('actions_updated')?.({ endCharacterActions: [row] });
    game.socket.get('actions_updated')?.({ endCharacterActions: [row] });
    await settle();
}

async function open(count = 2) {
    const next = mergeCraftTargets(null, null);
    addTarget({ id: 'a', type: 'item', itemHrid: item('bench'), count, mode: 'have', addedAt: 1 })(next);
    game.stored.set('craftPlannerTargets_c1', next);
    craftPlanner.initialize();
    craftPlanner.panel.show();
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    game.actions = [];
    game.opened = [];
    game.logs = 16;
});
afterEach(() => {
    craftPlanner.disable();
    craftingPlanWalk.stop('');
    craftingPlanWalk.disable();
    document.body.replaceChildren();
    vi.useRealTimers();
});

describe('walk what can start', () => {
    it.each([
        [
            'the count asked',
            8,
            'Step 2 of 2: craft 2 Bench',
            'Queued ✓ 8 Lumber, 2 Bench.',
            ['/actions/crafting/lumber', '/actions/crafting/bench'],
        ],
        [
            // 4 lumber make one bench, not the two the first plan counted on
            'fewer than asked',
            4,
            'Step 2 of 2: craft 1 Bench',
            'Queued ✓ 4 Lumber, 1 Bench. More Lumber can be queued; Bench waits for Lumber.',
            ['/actions/crafting/lumber', '/actions/crafting/bench'],
        ],
        [
            'a skipped step, which nothing later counts on',
            0,
            null,
            'Nothing queued. Skipped: Lumber. Bench waits for Lumber.',
            ['/actions/crafting/lumber'],
        ],
    ])('offers the next step from the real queue after %s', async (_case, lumber, second, end, opened) => {
        await open();
        press('▶ Walk what can start (2)');
        expect(strip()).toContain('Step 1 of 2: craft 8 Lumber');

        if (lumber) {
            await queue('/actions/crafting/lumber', lumber);
            press('Next');
            expect(strip()).toContain(second);
            await queue('/actions/crafting/bench', lumber / 4);
        } else press('Skip');

        expect(strip()).toContain(end);
        expect(game.opened).toEqual(opened);
    });

    // 2 benches from nothing: 16 logs, and a tree that always gives one is asked for 17
    it.each([
        ['as typed', 17, ['craft 8 Lumber', 'craft 2 Bench'], 'Queued ✓ about 17 Log, 8 Lumber, 2 Bench.'],
        [
            'with fewer, which is all that is counted on',
            8,
            ['craft 4 Lumber', 'craft 1 Bench'],
            'Queued ✓ about 8 Log, 4 Lumber, 1 Bench. Lumber waits for Log; Bench waits for Lumber; more Log can',
        ],
        ['with no count, which ends the walk', null, [], 'Queued ✓ Log with no count.'],
        ['not at all', 'skip', [], 'Nothing queued. Skipped: Log. Lumber waits for Log; Bench waits for Lumber.'],
    ])('gathers first, the gathering queued %s', async (_case, logs, crafts, end) => {
        game.logs = 0;
        await open();
        press('▶ Walk gathering and crafts (3)');
        expect(strip()).toContain('Step 1 of 3: gather at Tree, count 17 (about 17 Log)');

        if (logs === 'skip') press('Skip');
        else await queue('/actions/woodcutting/tree', logs);
        for (const [index, label] of crafts.entries()) {
            press('Next');
            expect(strip()).toContain(label);
            const count = Number(label.split(' ')[1]);
            await queue(index ? '/actions/crafting/bench' : '/actions/crafting/lumber', count);
        }

        expect(craftingPlanWalk.active).toBe(false);
        expect(strip()).toContain(end);
    });

    it('keeps a craft that uses up an item it does not hold waiting, gathering or not', () => {
        game.logs = 0;
        const steps = walkSteps([{ type: 'item', itemHrid: item('vise'), count: 1, mode: 'have' }]);

        expect(steps.map((step) => step.actionHrid.split('/').pop())).toEqual(['tree', 'lumber', 'bench']);
    });

    it('does not offer again what is queued behind an endless action', async () => {
        game.actions = [{ id: 99, ordinal: -1, actionHrid: '/actions/woodcutting/tree', hasMaxCount: false }];
        await open();
        press('▶ Walk what can start');

        await queue('/actions/crafting/lumber', 8);

        expect(strip()).toContain('Lumber is queued behind an endless action, so it will not start');
        expect(document.body.textContent).toContain('queued behind an endless action');
        await vi.advanceTimersByTimeAsync(3000);
        expect(button('Nothing can start yet').disabled).toBe(true);
    });

    it('says on the window and the bar that an endless action holds back what is added', async () => {
        const line = 'Tree never ends, so what you add waits behind it.';
        game.actions = [{ id: 99, ordinal: -1, actionHrid: '/actions/woodcutting/tree', hasMaxCount: false }];
        await open();
        expect(button('▶ Walk what can start').previousSibling.textContent).toContain(line);

        press('▶ Walk what can start');
        expect(strip()).toContain(line);

        game.actions = [];
        game.socket.get('actions_updated')?.({ endCharacterActions: [] });
        expect(strip()).not.toContain('never ends');
    });

    it('is gray with nothing to start', async () => {
        await open(0);

        expect(button('Nothing to craft').disabled).toBe(true);
    });

    it("ends its own walk when the setting goes off, and leaves another surface's", async () => {
        await open();
        press('▶ Walk what can start');
        craftPlanner.disable();
        expect(strip()).toBeUndefined();

        await open();
        craftingPlanWalk.start([{ key: 'craft:x', kind: 'craft', actionHrid: '/actions/x', actions: 1, count: 1 }]);
        craftPlanner.disable();
        expect(craftingPlanWalk.active).toBe(true);
    });
});
