/** @vitest-environment happy-dom */
/** The walk button, through the real window, plan and guided walk */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    actions: [],
    stored: new Map(),
    opened: [],
    events: new Map(),
    logs: 16,
    typed: [],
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
// The game's redrawn panel: the box is the opened action's
vi.mock('../../utils/action-panel-helper.js', async (importOriginal) => ({
    ...(await importOriginal()),
    findActionInput: (panel) => panel.querySelector('input'),
    resolveDetailPanel: () => ({ actionHrid: game.opened.at(-1) }),
}));
vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (input, value) => {
        input.value = String(value);
        game.typed.push(value);
    },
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
    game.typed = [];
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

    /** What is typed into the box of the action the walk just opened */
    async function box() {
        document.querySelector('[class*="SkillActionDetail_skillActionDetail"]')?.remove();
        document.body.insertAdjacentHTML(
            'beforeend',
            '<div class="SkillActionDetail_skillActionDetail__a"><input value="1" /></div>'
        );
        await vi.advanceTimersByTimeAsync(2000);
        return document.querySelector('[class*="SkillActionDetail_skillActionDetail"] input').value;
    }
    const TREE = '/actions/woodcutting/tree';
    const LUMBER = '/actions/crafting/lumber';

    /** 2 benches from 8 logs: gather 9, then 8 lumber, then the benches */
    async function walkFromEight() {
        game.logs = 8;
        await open();
        press('▶ Walk gathering and crafts (3)');
    }

    it('shows a queued gathering step as queued, types no count and offers every craft once', async () => {
        await walkFromEight();
        expect(await box()).toBe('9');
        await queue(TREE, 9);
        press('Next');
        expect(strip()).toContain('Step 2 of 3: craft 8 Lumber');

        press('‹');

        expect(strip()).toBe('Step 1 of 3: Queued ✓ gather at Tree, count 9 (about 9 Log)');
        expect(await box()).toBe('1');
        press('›');
        await queue(LUMBER, 8);
        press('Next');
        expect(strip()).toContain('Step 3 of 3: craft 2 Bench');
    });

    it('types a skipped gathering count again, and offers the crafts it feeds once it is queued', async () => {
        await walkFromEight();
        press('Skip');
        expect(strip()).toContain('craft 4 Lumber');

        press('‹');

        expect(await box()).toBe('9');
        await queue(TREE, 9);
        press('Next');
        expect(strip()).toContain('craft 8 Lumber');
        await queue(LUMBER, 8);
        press('Next');
        expect(strip()).toContain('craft 2 Bench');
    });

    it('counts no craft on a gathering step left open, and returns to it', async () => {
        game.logs = 0;
        await open();
        press('▶ Walk gathering and crafts (3)');

        press('›');

        expect(strip()).toContain('craft Lumber: nothing more of it can be queued now');
        expect(await box()).toBe('1');
        press('Skip');
        expect(strip()).toContain('gather at Tree, count 17');
        expect(await box()).toBe('17');
    });

    it('works the shown step out again when the reply for the one left behind arrives late', async () => {
        await open();
        press('▶ Walk what can start (2)');
        press('›');
        expect(strip()).toContain('craft Bench: nothing more of it can be queued now');
        expect(await box()).toBe('1');

        await queue(LUMBER, 8);
        await vi.advanceTimersByTimeAsync(2000);

        expect(strip()).toContain('Step 2 of 2: craft 2 Bench');
        expect(document.querySelector('[class*="SkillActionDetail_skillActionDetail"] input').value).toBe('2');
    });

    it('counts an open gathering step again after crafts were queued', async () => {
        await walkFromEight();
        press('›');
        expect(strip()).toContain('craft 4 Lumber');
        await queue(LUMBER, 4);
        // 4 more logs came in: 4 are still short instead of 8
        game.logs = 12;

        press('‹');

        expect(strip()).toContain('gather at Tree, count 5 (about 5 Log)');
        expect(await box()).toBe('5');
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

    it('offers no gathering step for what is already gathered with no count', async () => {
        game.logs = 0;
        game.actions = [{ id: 99, ordinal: -1, actionHrid: '/actions/woodcutting/tree', hasMaxCount: false }];

        await open();

        expect(button('Nothing can start yet').previousSibling.textContent).toContain('Tree never ends');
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
