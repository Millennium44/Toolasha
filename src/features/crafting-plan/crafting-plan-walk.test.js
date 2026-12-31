/** @vitest-environment happy-dom */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    settings: { craftingPlan_guidedWalk: true },
    inventory: new Map(),
    wsHandlers: new Map(),
    dmHandlers: new Map(),
    navigatedActions: [],
    navigatedMarket: [],
    filled: [],
    panelActionHrid: null,
    navigateSucceeds: true,
    /** The action queue `endCharacterActions` re-lists alongside anything new */
    currentActions: [],
    geometry: [],
    /** itemHrid -> the gathering action that drops it */
    gathering: new Map(),
    clientData: null,
    skills: null,
    bag: [],
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key],
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
        Z_FLOATING_PANEL: 9000,
    },
}));

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => mocks.wsHandlers.set(type, handler),
        off: (type) => mocks.wsHandlers.delete(type),
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => mocks.dmHandlers.set(event, handler),
        off: (event) => mocks.dmHandlers.delete(event),
        getCurrentActions: () => mocks.currentActions,
        getInitClientData: () => mocks.clientData,
        getSkills: () => mocks.skills,
        getInventory: () => mocks.bag,
    },
}));

vi.mock('../../utils/house-cost-calculator.js', () => ({
    getInventoryCount: (itemHrid) => mocks.inventory.get(itemHrid) || 0,
}));

vi.mock('../../utils/item-navigation.js', () => ({
    navigateToEnhanceItem: () => false,
    findActionForItem: (itemHrid, { canGather = () => true } = {}) => {
        const actionHrid = mocks.gathering.get(itemHrid);
        if (!actionHrid || !canGather(mocks.clientData?.actionDetailMap?.[actionHrid] || {})) return null;
        return { actionHrid, type: 'gathering' };
    },
    navigateToAlchemyItem: () => ({ opened: false, selected: false }),
    navigateToAction: (actionHrid) => {
        mocks.navigatedActions.push(actionHrid);
        return mocks.navigateSucceeds;
    },
}));

vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: (itemHrid) => mocks.navigatedMarket.push(itemHrid),
}));

vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: async (_panel, key) => mocks.geometry.push(['restore', key]),
    saveGeometry: async (key, geometry) => mocks.geometry.push(['save', key, geometry]),
    clearPosition: async (key) => mocks.geometry.push(['clear', key]),
    clampPanelToViewport: () => mocks.geometry.push(['clamp']),
    markPanelInteracted: () => {},
}));

vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (input, value) => {
        input.value = String(value);
        mocks.filled.push({ input, value });
    },
}));

vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: (panel) => panel.querySelector('input'),
    resolveDetailPanel: () => ({ actionHrid: mocks.panelActionHrid }),
}));

vi.mock('../../core/storage.js', () => ({ default: { get: async () => ({}), set: async () => true } }));

const { draggableModals } = await import('../ui/draggable-modals.js');
const { bringPanelToFront, registerFloatingPanel, unregisterFloatingPanel } =
    await import('../../utils/panel-z-index.js');
const {
    default: craftingPlanWalk,
    buildWalkSteps,
    WALK_KEY_ATTRIBUTE,
    CRAFTING_PLAN_STARTER,
} = await import('./crafting-plan-walk.js');

/** A craft node, sized for the whole run. */
function craft(itemHrid, itemName, quantity, actionHrid, actionsNeeded, children = []) {
    return { itemHrid, itemName, quantity, strategy: 'craft', actionHrid, actionsNeeded, children };
}

/** A buy leaf. */
function buy(itemHrid, itemName, quantity) {
    return { itemHrid, itemName, quantity, strategy: 'buy', actionHrid: null, actionsNeeded: 0, children: [] };
}

/** Boots ← leather ← hide, with a thread bought outright. */
function bootsPlan() {
    return craft('/items/boots', 'Boots', 10, '/actions/crafting/boots', 10, [
        craft('/items/leather', 'Rough Leather', 40, '/actions/tailoring/leather', 40, [
            buy('/items/hide', 'Hide', 120),
        ]),
        buy('/items/thread', 'Thread', 20),
    ]);
}

/**
 * One craft step for an action, enough for the walk to stand on.
 * @param {string} actionHrid - The action
 * @returns {Object} A walk step
 */
function step(actionHrid) {
    return {
        key: `craft:${actionHrid}`,
        kind: 'craft',
        itemHrid: '/items/x',
        itemName: 'X',
        actionHrid,
        count: 1,
        actions: 1,
    };
}

/** Put a detail panel with a count box on the page. */
function mountPanel(actionHrid) {
    mocks.panelActionHrid = actionHrid;
    document.body.innerHTML = '<div class="SkillActionDetail_skillActionDetail__abc"><input value="1" /></div>';
    return document.querySelector('input');
}

function strip() {
    return document.getElementById('mwi-crafting-walk-strip');
}

function stripText() {
    return strip()?.querySelector('[data-role="label"]')?.textContent || '';
}

beforeEach(() => {
    vi.useFakeTimers();
    mocks.settings = { craftingPlan_guidedWalk: true };
    mocks.inventory = new Map();
    mocks.wsHandlers = new Map();
    mocks.dmHandlers = new Map();
    mocks.navigatedActions = [];
    mocks.navigatedMarket = [];
    mocks.filled = [];
    mocks.geometry = [];
    mocks.panelActionHrid = null;
    mocks.navigateSucceeds = true;
    mocks.currentActions = [];
    mocks.gathering = new Map();
    mocks.clientData = null;
    mocks.skills = null;
    mocks.bag = [];
    document.body.innerHTML = '';
    craftingPlanWalk.isInitialized = false;
    craftingPlanWalk.unregisterHandlers = [];
    craftingPlanWalk.initialize();
});

afterEach(() => {
    craftingPlanWalk.disable();
    vi.useRealTimers();
});

describe('buildWalkSteps', () => {
    test('emits steps leaves first, with the root last', () => {
        const steps = buildWalkSteps(bootsPlan());

        expect(steps.map((step) => step.key)).toEqual([
            'buy:/items/hide',
            'craft:/actions/tailoring/leather',
            'buy:/items/thread',
            'craft:/actions/crafting/boots',
        ]);
        expect(steps[1]).toMatchObject({ kind: 'craft', itemName: 'Rough Leather', count: 40, actions: 40 });
        expect(steps[0]).toMatchObject({ kind: 'buy', itemName: 'Hide', count: 120 });
    });

    test('an item reached down two branches is one step, summed, at its deepest position', () => {
        const plan = craft('/items/tool', 'Tool', 1, '/actions/crafting/tool', 1, [
            craft('/items/part', 'Part', 2, '/actions/crafting/part', 2, [buy('/items/ore', 'Ore', 4)]),
            buy('/items/ore', 'Ore', 3),
        ]);

        const steps = buildWalkSteps(plan);
        expect(steps.map((step) => step.key)).toEqual([
            'buy:/items/ore',
            'craft:/actions/crafting/part',
            'craft:/actions/crafting/tool',
        ]);
        expect(steps[0].count).toBe(7);
    });

    test('shared multi-output demand queues only the actions needed for the combined yield', () => {
        const plan = craft('/items/crate', 'Crate', 1, '/actions/brewing/crate', 1, [
            ...Array.from({ length: 4 }, () => ({
                ...craft('/items/crushed_amber', 'Crushed Amber', 10, '/actions/crafting/crushed_amber', 1, [
                    buy('/items/amber', 'Amber', 1),
                ]),
                outputCount: 15,
            })),
        ]);

        const steps = buildWalkSteps(plan);
        const step = steps.find((entry) => entry.itemHrid === '/items/crushed_amber');
        const amberStep = steps.find((entry) => entry.itemHrid === '/items/amber');

        expect(step).toMatchObject({ count: 40, actions: 3, outputCount: 15 });
        expect(amberStep.count).toBe(3);
    });

    test('a buy leg consumes earlier output before a later craft needs another action', () => {
        // This is the captured 15-output Crushed Amber action. The task planner
        // tests below establish the real Super Tea craft → buy → craft legs.
        const plan = craft('/items/group', 'Group', 1, '/actions/group', 1, [
            craft('/items/crushed_amber', 'Crushed Amber', 7, '/actions/crafting/crushed_amber', 1, [
                buy('/items/amber', 'Amber', 1),
            ]),
            buy('/items/crushed_amber', 'Crushed Amber', 6),
            craft('/items/crushed_amber', 'Crushed Amber', 7, '/actions/crafting/crushed_amber', 1, [
                buy('/items/amber', 'Amber', 1),
            ]),
        ]);
        plan.children[0].outputCount = 15;
        plan.children[2].outputCount = 15;

        const steps = buildWalkSteps(plan);
        const crushed = steps.find((entry) => entry.itemHrid === '/items/crushed_amber');
        const amber = steps.find((entry) => entry.itemHrid === '/items/amber');

        expect(crushed).toMatchObject({ kind: 'craft', count: 14, actions: 2, outputCount: 15 });
        expect(steps.some((entry) => entry.key === 'buy:/items/crushed_amber')).toBe(false);
        expect(amber).toMatchObject({ kind: 'buy', count: 2 });
    });

    test('bag stock reduces the merged multi-output step prefilled into the action panel', () => {
        const plan = {
            strategy: 'group',
            children: [
                craft('/items/super_cooking_tea', 'Super Cooking Tea', 10, '/actions/brewing/super_cooking_tea', 10, [
                    {
                        ...craft('/items/crushed_amber', 'Crushed Amber', 10, '/actions/crafting/crushed_amber', 1, [
                            buy('/items/amber', 'Amber', 1),
                        ]),
                        outputCount: 15,
                    },
                ]),
                craft('/items/super_brewing_tea', 'Super Brewing Tea', 10, '/actions/brewing/super_brewing_tea', 10, [
                    {
                        ...craft('/items/crushed_amber', 'Crushed Amber', 10, '/actions/crafting/crushed_amber', 1, [
                            buy('/items/amber', 'Amber', 1),
                        ]),
                        outputCount: 15,
                    },
                ]),
            ],
        };
        const steps = buildWalkSteps(plan, {
            inventory: [{ itemHrid: '/items/crushed_amber', count: 5, itemLocationHrid: '/item_locations/inventory' }],
        });
        const crushed = steps.find((entry) => entry.itemHrid === '/items/crushed_amber');

        expect(crushed).toMatchObject({ count: 20, actions: 1, outputCount: 15 });
        mountPanel('/actions/crafting/crushed_amber');
        craftingPlanWalk.start([crushed]);
        vi.advanceTimersByTime(100);

        expect(mocks.filled).toHaveLength(1);
        expect(mocks.filled[0].value).toBe(1);
    });

    test('an Advanced Tea Crate walk buys enough gems for its ten captured recipe branches', () => {
        const gemRecipes = [
            ['/items/super_milking_tea', '/items/crushed_pearl', '/items/pearl'],
            ['/items/super_foraging_tea', '/items/crushed_pearl', '/items/pearl'],
            ['/items/super_woodcutting_tea', '/items/crushed_pearl', '/items/pearl'],
            ['/items/super_cooking_tea', '/items/crushed_amber', '/items/amber'],
            ['/items/super_brewing_tea', '/items/crushed_amber', '/items/amber'],
            ['/items/super_alchemy_tea', '/items/crushed_amber', '/items/amber'],
            ['/items/super_enhancing_tea', '/items/crushed_amber', '/items/amber'],
            ['/items/super_cheesesmithing_tea', '/items/crushed_garnet', '/items/garnet'],
            ['/items/super_crafting_tea', '/items/crushed_jade', '/items/jade'],
            ['/items/super_tailoring_tea', '/items/crushed_amethyst', '/items/amethyst'],
        ];
        const plan = craft(
            '/items/advanced_tea_crate',
            'Advanced Tea Crate',
            1,
            '/actions/brewing/advanced_tea_crate',
            1,
            gemRecipes.map(([teaHrid, crushedHrid, gemHrid]) =>
                craft(teaHrid, teaHrid.split('/').pop(), 10, `/actions/brewing/${teaHrid.split('/').pop()}`, 10, [
                    {
                        ...craft(
                            crushedHrid,
                            crushedHrid.split('/').pop(),
                            10,
                            `/actions/crafting/${crushedHrid.split('/').pop()}`,
                            1,
                            [buy(gemHrid, gemHrid.split('/').pop(), 1)]
                        ),
                        outputCount: 15,
                    },
                ])
            )
        );

        const steps = buildWalkSteps(plan);
        const countFor = (itemHrid) => steps.find((step) => step.itemHrid === itemHrid)?.count;

        expect(countFor('/items/amber')).toBe(3);
        expect(countFor('/items/pearl')).toBe(2);
        expect(countFor('/items/garnet')).toBe(1);
        expect(countFor('/items/jade')).toBe(1);
        expect(countFor('/items/amethyst')).toBe(1);
        expect(steps.find((step) => step.itemHrid === '/items/crushed_amber')).toMatchObject({ count: 40, actions: 3 });
        expect(steps.find((step) => step.itemHrid === '/items/crushed_pearl')).toMatchObject({ count: 30, actions: 2 });
    });

    test('coins and empty legs are not steps', () => {
        const plan = craft('/items/thing', 'Thing', 1, '/actions/crafting/thing', 1, [
            buy('/items/coin', 'Coin', 5000),
            buy('/items/dust', 'Dust', 0),
        ]);

        expect(buildWalkSteps(plan).map((step) => step.key)).toEqual(['craft:/actions/crafting/thing']);
    });
});

describe('walking a plan', () => {
    test('a buy step says so on the page, so a material row hides its own Next, until the walk ends', () => {
        craftingPlanWalk.start([
            { key: 'buy:/items/hide', kind: 'buy', itemHrid: '/items/hide', itemName: 'Hide', count: 2 },
        ]);
        expect(document.documentElement.hasAttribute('data-mwi-walk-buying')).toBe(true);
        craftingPlanWalk.stop('');
        expect(document.documentElement.hasAttribute('data-mwi-walk-buying')).toBe(false);
    });

    test('a step navigates and pre-fills but presses nothing', () => {
        const input = mountPanel('/items/hide-market');
        craftingPlanWalk.start([
            {
                key: 'craft:/a',
                kind: 'craft',
                itemHrid: '/items/x',
                itemName: 'X',
                actionHrid: '/a',
                count: 4,
                actions: 4,
            },
        ]);

        mocks.panelActionHrid = '/a';
        vi.advanceTimersByTime(200);

        expect(mocks.navigatedActions).toEqual(['/a']);
        expect(mocks.filled).toEqual([{ input, value: 4 }]);
        // Nothing on the page was clicked: the walk owns only its own strip
        expect(stripText()).toBe('Step 1 of 1: craft 4 X');
    });

    test('the seam hook runs once per step, before that step navigates', () => {
        const seen = [];
        craftingPlanWalk.onStepAboutToRun = (step) =>
            seen.push({ step: step.key, navigated: [...mocks.navigatedActions] });

        const steps = buildWalkSteps(bootsPlan());
        craftingPlanWalk.start(steps);
        // Hide is a buy step; satisfy it so the walk moves to the first craft
        mocks.inventory.set('/items/hide', 120);
        mocks.dmHandlers.get('items_updated')();
        // The bought step is finished; the next one opens only on the player's Next
        expect(seen.map((entry) => entry.step)).toEqual(['buy:/items/hide']);
        craftingPlanWalk.next();

        expect(seen.map((entry) => entry.step)).toEqual(['buy:/items/hide', 'craft:/actions/tailoring/leather']);
        // The hook for the craft step ran before its navigation
        expect(seen[1].navigated).toEqual([]);
        expect(mocks.navigatedActions).toEqual(['/actions/tailoring/leather']);
        craftingPlanWalk.onStepAboutToRun = null;
    });

    /*
     * The walk is a singleton three surfaces share, and one of them — the
     * ironcow queue walk — starts a walk without installing a hook of its own.
     * A hook that outlived its walk would fire for those steps and re-reserve a
     * plan the player finished with against a bag it has no claim on: the claim
     * is restamped (so the ledger's TTL never expires it) and recomputed
     * against an inventory some other walk is spending, so it grows. Every
     * other plan then reads that stock as taken.
     */
    test('the seam hook does not outlive the walk that installed it', () => {
        const seen = [];
        craftingPlanWalk.onStepAboutToRun = (step) => seen.push(step.key);

        craftingPlanWalk.start([step('/a')]);
        expect(seen).toEqual(['craft:/a']);
        craftingPlanWalk.stop('');

        // Another surface's walk, with no hook of its own
        craftingPlanWalk.start([step('/b')]);
        expect(seen).toEqual(['craft:/a']);
    });

    test('a hook installed for one walk does not carry into the next one started over it', () => {
        const seen = [];
        craftingPlanWalk.onStepAboutToRun = (step) => seen.push(step.key);

        craftingPlanWalk.start([step('/a')]);
        // Started over the running walk rather than after it ends — `start()`
        // stops the old one itself, and the hook goes with it
        craftingPlanWalk.start([step('/b')]);
        expect(seen).toEqual(['craft:/a']);
    });

    test('actions_updated naming the step advances it; an unrelated one does not', () => {
        craftingPlanWalk.start([
            {
                key: 'craft:/a',
                kind: 'craft',
                itemHrid: '/items/x',
                itemName: 'X',
                actionHrid: '/a',
                count: 1,
                actions: 1,
            },
            {
                key: 'craft:/b',
                kind: 'craft',
                itemHrid: '/items/y',
                itemName: 'Y',
                actionHrid: '/b',
                count: 2,
                actions: 2,
            },
        ]);
        const onActions = mocks.wsHandlers.get('actions_updated');

        onActions({ endCharacterActions: [{ actionHrid: '/actions/somewhere/else' }] });
        expect(stripText()).toContain('Step 1 of 2');

        onActions({ endCharacterActions: [{ actionHrid: '/a' }] });
        // Queued: the step reads as done and nothing else opens until Next
        expect(stripText()).toBe('Step 1 of 2: Queued ✓ craft 1 X');
        expect(mocks.navigatedActions).toEqual(['/a']);
        craftingPlanWalk.next();
        expect(stripText()).toBe('Step 2 of 2: craft 2 Y');
        expect(mocks.navigatedActions).toEqual(['/a', '/b']);
    });

    test('an action the step began with, re-listed, is not a press — only a new one is', () => {
        // `endCharacterActions` carries existing actions alongside new ones, so
        // a step whose action the player is already running must not advance on
        // the next queue event of any kind
        mocks.currentActions = [{ id: 'already-running', actionHrid: '/a' }];
        craftingPlanWalk.start([
            {
                key: 'craft:/a',
                kind: 'craft',
                itemHrid: '/items/x',
                itemName: 'X',
                actionHrid: '/a',
                count: 1,
                actions: 1,
            },
            {
                key: 'craft:/b',
                kind: 'craft',
                itemHrid: '/items/y',
                itemName: 'Y',
                actionHrid: '/b',
                count: 2,
                actions: 2,
            },
        ]);
        const onActions = mocks.wsHandlers.get('actions_updated');

        // Somebody else's queue edit; the payload re-lists the running action
        onActions({ endCharacterActions: [{ id: 'already-running', actionHrid: '/a' }] });
        expect(stripText()).toContain('Step 1 of 2');

        // The player's own press: a queue entry the step did not start with
        onActions({
            endCharacterActions: [
                { id: 'already-running', actionHrid: '/a' },
                { id: 'just-queued', actionHrid: '/a' },
            ],
        });
        expect(stripText()).toBe('Step 1 of 2: Queued ✓ craft 1 X');
        craftingPlanWalk.next();
        expect(stripText()).toBe('Step 2 of 2: craft 2 Y');
    });

    test('a buy step opens the marketplace and advances once the item is held', () => {
        mocks.inventory.set('/items/hide', 5);
        craftingPlanWalk.start([
            {
                key: 'buy:/items/hide',
                kind: 'buy',
                itemHrid: '/items/hide',
                itemName: 'Hide',
                actionHrid: null,
                count: 10,
                actions: 0,
            },
            {
                key: 'craft:/a',
                kind: 'craft',
                itemHrid: '/items/x',
                itemName: 'X',
                actionHrid: '/a',
                count: 1,
                actions: 1,
            },
        ]);

        expect(mocks.navigatedMarket).toEqual(['/items/hide']);
        const onItems = mocks.dmHandlers.get('items_updated');

        // A partial fill is not the step
        mocks.inventory.set('/items/hide', 12);
        onItems();
        expect(stripText()).toContain('Step 1 of 2');

        mocks.inventory.set('/items/hide', 15);
        onItems();
        expect(stripText()).toBe('Step 1 of 2: Done ✓ buy 10 Hide');
        craftingPlanWalk.next();
        expect(stripText()).toBe('Step 2 of 2: craft 1 X');
    });

    describe('the bar can be moved', () => {
        const oneStep = () =>
            craftingPlanWalk.start([
                {
                    key: 'craft:/a',
                    kind: 'craft',
                    itemHrid: '/items/x',
                    itemName: 'X',
                    actionHrid: '/a',
                    count: 1,
                    actions: 1,
                },
                {
                    key: 'craft:/b',
                    kind: 'craft',
                    itemHrid: '/items/y',
                    itemName: 'Y',
                    actionHrid: '/b',
                    count: 1,
                    actions: 1,
                },
            ]);
        const handle = () => strip().querySelector('[data-role="handle"]');
        const pointer = (type, target, x, y) => {
            const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
            target.dispatchEvent(event);
        };

        test('has a clear handle, a default under the header at the top, and asks for the saved spot', async () => {
            document.body.innerHTML = '<div class="Header_header__x"></div>';
            document.querySelector('.Header_header__x').getBoundingClientRect = () => ({ bottom: 40 });
            oneStep();

            expect(handle().textContent).toBe('⠿');
            expect(handle().title).toContain('Drag to move');
            expect(strip().style.top).toBe('48px');
            expect(strip().style.bottom).toBe('auto');
            await Promise.resolve();
            await Promise.resolve();
            expect(mocks.geometry).toContainEqual(['restore', 'craftingWalkStrip']);
        });

        test('dragging by the handle moves it and remembers where it was dropped', async () => {
            oneStep();
            pointer('pointerdown', handle(), 100, 60);
            pointer('pointermove', document, 300, 200);
            pointer('pointerup', document, 300, 200);
            await Promise.resolve();
            await Promise.resolve();

            expect(strip().style.left).not.toBe('');
            const saved = mocks.geometry.find((entry) => entry[0] === 'save');
            expect(saved[1]).toBe('craftingWalkStrip');
            expect(Number.isFinite(saved[2].left) && Number.isFinite(saved[2].top)).toBe(true);
        });

        test('pressing a button never starts a drag, and the buttons still work', () => {
            oneStep();
            pointer('pointerdown', strip().querySelector('[data-role="skip"]'), 100, 60);
            pointer('pointermove', document, 300, 200);
            pointer('pointerup', document, 300, 200);
            expect(mocks.geometry.some((entry) => entry[0] === 'save')).toBe(false);

            strip().querySelector('[data-role="skip"]').click();
            expect(craftingPlanWalk.currentStep().key).toBe('craft:/b');
        });

        test('a double-click on the handle puts the bar back and forgets the saved spot', async () => {
            oneStep();
            strip().style.left = '500px';
            strip().style.top = '300px';
            handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            await Promise.resolve();
            await Promise.resolve();

            expect(strip().style.top).not.toBe('300px');
            expect(mocks.geometry).toContainEqual(['clear', 'craftingWalkStrip']);
        });

        test('it is pulled back on screen after a resize, and the listener goes when the walk ends', () => {
            oneStep();
            mocks.geometry = [];
            window.dispatchEvent(new Event('resize'));
            expect(mocks.geometry).toContainEqual(['clamp']);

            craftingPlanWalk.stop('');
            mocks.geometry = [];
            window.dispatchEvent(new Event('resize'));
            expect(mocks.geometry).toEqual([]);
            expect(strip()).toBeNull();
        });

        test('on a phone it is full width at the bottom, with no handle and no drag', () => {
            mocks.settings.mobileMode = 'on';
            oneStep();

            expect(handle()).toBeNull();
            expect(strip().style.left).toBe('8px');
            expect(strip().style.right).toBe('8px');
            expect(strip().style.bottom).toContain('64px');
            expect(mocks.geometry.some((entry) => entry[0] === 'restore')).toBe(false);
        });

        test('its label wraps instead of hiding what it asks for', () => {
            oneStep();
            const label = strip().querySelector('[data-role="label"]');
            expect(label.style.whiteSpace).toBe('normal');
            expect(label.style.overflow).not.toBe('hidden');
        });
    });

    describe('how the walk ends', () => {
        const three = () =>
            craftingPlanWalk.start(
                ['a', 'b', 'c'].map((name) => ({
                    key: `craft:/${name}`,
                    kind: 'craft',
                    itemHrid: `/items/${name}`,
                    itemName: name.toUpperCase(),
                    shortName: name.toUpperCase(),
                    actionHrid: `/${name}`,
                    count: 1,
                    actions: 1,
                })),
                'crafting-plan',
                { finalNote: 'The new rows wait behind Golem Cave.' }
            );
        const press = (actionHrid) =>
            mocks.wsHandlers.get('actions_updated')({ endCharacterActions: [{ id: `n${actionHrid}`, actionHrid }] });

        test('a full success says complete, with the note the caller asked for', () => {
            three();
            press('/a');
            craftingPlanWalk.next();
            press('/b');
            craftingPlanWalk.next();
            press('/c');
            expect(stripText()).toBe('Queued ✓ Walk complete. The new rows wait behind Golem Cave.');
        });

        test('skipped steps are named and said not to be queued', () => {
            three();
            craftingPlanWalk.skip();
            press('/b');
            craftingPlanWalk.next();
            craftingPlanWalk.skip();
            expect(stripText()).toBe(
                'Walk finished: A and C were skipped, so they are not queued. The new rows wait behind Golem Cave.'
            );
            expect(stripText()).not.toContain('Walk complete');
        });

        test('one skipped step on the last row reads the same way', () => {
            three();
            press('/a');
            craftingPlanWalk.next();
            press('/b');
            craftingPlanWalk.next();
            craftingPlanWalk.skip();
            expect(stripText()).toContain('Walk finished: C was skipped, so it is not queued.');
        });

        test('Stop says nothing of completion', () => {
            three();
            craftingPlanWalk.stop('');
            expect(strip()).toBeNull();
        });
    });

    describe('a queued step waits for the player’s Next', () => {
        const twoSteps = () =>
            craftingPlanWalk.start([
                {
                    key: 'craft:/a',
                    kind: 'craft',
                    itemHrid: '/items/x',
                    itemName: 'X',
                    actionHrid: '/a',
                    count: 1,
                    actions: 1,
                },
                {
                    key: 'craft:/b',
                    kind: 'craft',
                    itemHrid: '/items/y',
                    itemName: 'Y',
                    actionHrid: '/b',
                    count: 2,
                    actions: 2,
                },
            ]);
        const press = (actionHrid, extra = {}) =>
            mocks.wsHandlers.get('actions_updated')({
                endCharacterActions: [{ id: `new-${actionHrid}`, actionHrid, ...extra }],
            });
        const nextButton = () => document.querySelector('[data-role="next"]');

        test('a queued row does not navigate, and shows Queued ✓ with a Next button', () => {
            twoSteps();
            press('/a');

            expect(mocks.navigatedActions).toEqual(['/a']);
            expect(stripText()).toContain('Queued ✓');
            expect(nextButton().hidden).toBe(false);
            expect(craftingPlanWalk.currentStep().key).toBe('craft:/a');
        });

        test('Next opens the following step once; a double press cannot skip one', () => {
            twoSteps();
            press('/a');
            nextButton().click();
            nextButton().click();
            craftingPlanWalk.next();

            expect(mocks.navigatedActions).toEqual(['/a', '/b']);
            expect(craftingPlanWalk.currentStep().key).toBe('craft:/b');
            expect(nextButton().hidden).toBe(true);
        });

        test('Next does nothing on a step that has not been queued', () => {
            twoSteps();
            craftingPlanWalk.next();
            expect(mocks.navigatedActions).toEqual(['/a']);
            expect(craftingPlanWalk.currentStep().key).toBe('craft:/a');
        });

        test('a further queue event for a finished step changes nothing', () => {
            twoSteps();
            press('/a');
            press('/b');
            expect(mocks.navigatedActions).toEqual(['/a']);
            expect(craftingPlanWalk.currentStep().key).toBe('craft:/a');
        });

        test('Skip and Stop work in the queued state', () => {
            twoSteps();
            press('/a');
            document.querySelector('[data-role="skip"]').click();
            expect(craftingPlanWalk.currentStep().key).toBe('craft:/b');

            press('/b');
            document.querySelector('[data-role="stop"]').click();
            expect(craftingPlanWalk.active).toBe(false);
        });

        test('the last step ends the walk in a Done state, with no Next to press', () => {
            twoSteps();
            press('/a');
            craftingPlanWalk.next();
            press('/b');

            expect(craftingPlanWalk.active).toBe(false);
            expect(stripText()).toBe('Queued ✓ Walk complete.');
            expect(mocks.navigatedActions).toEqual(['/a', '/b']);
        });

        test('a character switch ends the walk; nothing advances on its own afterwards', () => {
            twoSteps();
            press('/a');
            mocks.dmHandlers.get('character_switching')();
            expect(craftingPlanWalk.active).toBe(false);
            press('/b');
            craftingPlanWalk.next();
            expect(mocks.navigatedActions).toEqual(['/a']);
        });
    });

    test('Skip advances without acting on the step', () => {
        craftingPlanWalk.start([
            {
                key: 'buy:/items/hide',
                kind: 'buy',
                itemHrid: '/items/hide',
                itemName: 'Hide',
                actionHrid: null,
                count: 10,
                actions: 0,
            },
            {
                key: 'craft:/a',
                kind: 'craft',
                itemHrid: '/items/x',
                itemName: 'X',
                actionHrid: '/a',
                count: 1,
                actions: 1,
            },
        ]);

        strip().querySelector('[data-role="skip"]').click();

        expect(stripText()).toBe('Step 2 of 2: craft 1 X');
        // Nothing was bought and no count was typed for the skipped step
        expect(mocks.inventory.get('/items/hide')).toBeUndefined();
        expect(mocks.filled).toEqual([]);
    });

    test('Stop ends the walk and clears the strip', () => {
        craftingPlanWalk.start(buildWalkSteps(bootsPlan()));
        expect(strip()).not.toBeNull();

        strip().querySelector('[data-role="stop"]').click();

        expect(strip()).toBeNull();
        expect(craftingPlanWalk.currentStep()).toBeNull();
        // A message that arrives after the walk has stopped moves nothing
        mocks.wsHandlers.get('actions_updated')({
            endCharacterActions: [{ actionHrid: '/actions/tailoring/leather' }],
        });
        expect(strip()).toBeNull();
    });

    test('a character switch mid-walk ends it', () => {
        craftingPlanWalk.start(buildWalkSteps(bootsPlan()));
        expect(craftingPlanWalk.currentStep()).not.toBeNull();

        mocks.dmHandlers.get('character_switching')();

        expect(craftingPlanWalk.currentStep()).toBeNull();
        expect(stripText()).toContain('Character switched');
    });

    test('the current step is marked in the plan tree it was drawn from', () => {
        document.body.innerHTML = `<div ${WALK_KEY_ATTRIBUTE}="craft:/a"></div><div ${WALK_KEY_ATTRIBUTE}="craft:/b"></div>`;
        craftingPlanWalk.start([
            {
                key: 'craft:/a',
                kind: 'craft',
                itemHrid: '/items/x',
                itemName: 'X',
                actionHrid: '/a',
                count: 1,
                actions: 1,
            },
            {
                key: 'craft:/b',
                kind: 'craft',
                itemHrid: '/items/y',
                itemName: 'Y',
                actionHrid: '/b',
                count: 1,
                actions: 1,
            },
        ]);

        expect(document.querySelectorAll('.mwi-crafting-walk-current')).toHaveLength(1);
        expect(document.querySelector('.mwi-crafting-walk-current').getAttribute(WALK_KEY_ATTRIBUTE)).toBe('craft:/a');

        mocks.wsHandlers.get('actions_updated')({ endCharacterActions: [{ actionHrid: '/a' }] });
        craftingPlanWalk.next();

        expect(document.querySelector('.mwi-crafting-walk-current').getAttribute(WALK_KEY_ATTRIBUTE)).toBe('craft:/b');
    });

    test('a count is never typed into a panel showing somebody else’s action', () => {
        mountPanel('/actions/somewhere/else');
        craftingPlanWalk.start([
            {
                key: 'craft:/a',
                kind: 'craft',
                itemHrid: '/items/x',
                itemName: 'X',
                actionHrid: '/a',
                count: 4,
                actions: 4,
            },
        ]);

        vi.advanceTimersByTime(3000);

        expect(mocks.filled).toEqual([]);
    });
});

test("a short step's warning is still said when nothing is left to follow it", () => {
    const rows = [[step('/b')], []];
    craftingPlanWalk.start([{ ...step('/a'), count: 5, verifyCount: true }], CRAFTING_PLAN_STARTER, {
        replan: () => rows.shift() || [],
    });
    mocks.wsHandlers.get('actions_updated')({
        endCharacterActions: [{ id: 1, actionHrid: '/a', hasMaxCount: true, maxCount: 2 }],
    });
    craftingPlanWalk.next();

    expect(document.getElementById('mwi-crafting-walk-strip').textContent).toContain(
        '2 queued, not the 5 filled in, so later steps may run short.'
    );
});

describe('turning Crafting Plan off while another surface walks', () => {
    const steps = () => [
        { key: 'craft:/a', kind: 'craft', itemHrid: '/items/x', itemName: 'X', actionHrid: '/a', count: 1, actions: 1 },
    ];

    test('an Iron Cow walk survives Crafting Plan disabling, listeners and all', () => {
        craftingPlanWalk.start(steps(), 'ironcow-queue');
        craftingPlanWalk.disable(CRAFTING_PLAN_STARTER);

        expect(craftingPlanWalk.active).toBe(true);
        expect(craftingPlanWalk.steps).toHaveLength(1);
        // Still advancing: the actions and items listeners were not removed
        expect(mocks.wsHandlers.has('actions_updated')).toBe(true);
        expect(mocks.dmHandlers.has('items_updated')).toBe(true);
    });

    test('the deferred disable completes when that walk ends', () => {
        craftingPlanWalk.start(steps(), 'ironcow-queue');
        craftingPlanWalk.disable(CRAFTING_PLAN_STARTER);
        craftingPlanWalk.stop('Walk complete.');

        expect(mocks.wsHandlers.has('actions_updated')).toBe(false);
        expect(craftingPlanWalk.isInitialized).toBe(false);
    });

    test('a re-enable while the walk runs keeps the listeners after it ends', () => {
        craftingPlanWalk.start(steps(), 'ironcow-queue');
        craftingPlanWalk.disable(CRAFTING_PLAN_STARTER);
        craftingPlanWalk.initialize();
        craftingPlanWalk.stop('');

        expect(mocks.wsHandlers.has('actions_updated')).toBe(true);
    });

    test("Crafting Plan's own walk is ended by its disable, and a bare disable always tears down", () => {
        craftingPlanWalk.start(steps());
        craftingPlanWalk.disable(CRAFTING_PLAN_STARTER);
        expect(craftingPlanWalk.active).toBe(false);
        expect(mocks.wsHandlers.has('actions_updated')).toBe(false);

        craftingPlanWalk.initialize();
        craftingPlanWalk.start(steps(), 'ironcow-queue');
        craftingPlanWalk.disable();
        expect(craftingPlanWalk.active).toBe(false);
    });

    test('starting a new walk replaces the running one', () => {
        craftingPlanWalk.start(steps(), 'ironcow-queue');
        craftingPlanWalk.start(steps());
        expect(craftingPlanWalk.starter).toBe(CRAFTING_PLAN_STARTER);
        expect(craftingPlanWalk.steps).toHaveLength(1);
    });
});

describe('alchemy queue matching uses exact item identity', () => {
    const actionHrid = '/actions/alchemy/decompose';
    const itemHrid = '/items/enchanted_cloak';

    test('the baseline includes exact matches, not similarly named refined items', () => {
        mocks.currentActions = [
            { id: 1, actionHrid, primaryItemHash: `1::/item_locations/inventory::${itemHrid}::5` },
            { id: 2, actionHrid, primaryItemHash: `1::/item_locations/inventory::${itemHrid}_refined::5` },
            { id: 3, actionHrid, primaryItemHash: `/item_locations/inventory::${itemHrid}::7` },
            { id: 4, actionHrid, primaryItemHash: null },
        ];
        expect([...craftingPlanWalk._queuedIdsFor(actionHrid, itemHrid)]).toEqual([1, 3]);
    });

    test('a similarly named item does not complete the step, but the exact short hash does', () => {
        const current = { ...step(actionHrid), requiresItemHrid: itemHrid };
        craftingPlanWalk.queuedBefore = new Set();
        const spy = vi.spyOn(craftingPlanWalk, 'currentStep').mockReturnValue(current);
        try {
            craftingPlanWalk._onActionsUpdated({
                endCharacterActions: [
                    { id: 1, actionHrid, primaryItemHash: `1::/item_locations/inventory::${itemHrid}_refined::5` },
                ],
            });
            expect(current.done).not.toBe(true);
            expect(current.warn).toContain('does not count for this step');
            craftingPlanWalk._onActionsUpdated({
                endCharacterActions: [
                    { id: 2, actionHrid, primaryItemHash: `/item_locations/inventory::${itemHrid}::5` },
                ],
            });
            expect(current.done).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('another walk is running', () => {
    afterEach(() => {
        delete window.Toolasha;
    });

    test.each([
        ['openLootWalk', 'Stop the Open loot walk first.'],
        ['transmuteQueueWalk', 'Stop the alchemy walk first.'],
    ])('%s: nothing opens, and the strip says why', (name, reason) => {
        const other = { active: true };
        window.Toolasha = { Actions: { [name]: other } };
        mocks.navigatedActions.length = 0;
        expect(craftingPlanWalk.start([step('/actions/crafting/a')])).toBe(false);
        expect(craftingPlanWalk.active).toBe(false);
        expect(mocks.navigatedActions).toEqual([]);
        expect(stripText()).toBe(reason);

        other.active = false;
        expect(craftingPlanWalk.start([step('/actions/crafting/a')])).toBe(true);
        expect(stripText()).toContain('Step 1 of 1');
        craftingPlanWalk.stop();
    });

    test('an Open loot walk with nothing left but its Done does not stand in the way', () => {
        window.Toolasha = { Actions: { openLootWalk: { active: true, finished: true } } };
        expect(craftingPlanWalk.start([step('/actions/crafting/a')])).toBe(true);
        craftingPlanWalk.stop();
    });
});

describe('a material step with Iron Cow Mode on', () => {
    const material = (itemHrid, itemName) => ({ key: `buy:${itemHrid}`, kind: 'buy', itemHrid, itemName, count: 2 });

    test.each([
        [false, ['/items/hide'], [], 'Step 1 of 2: buy 2 Hide'],
        [true, [], ['/actions/milking/cow'], 'Skipped Hide: get it yourself. Step 2 of 2: gather 2 Milk'],
        [true, [], [], 'Walk finished: Hide and Milk were skipped'],
    ])('mode %s', (ironCow, market, actions, text) => {
        mocks.settings.ironCow_enabled = ironCow;
        // The last row has nowhere to gather either material
        if (!text.startsWith('Walk')) mocks.gathering.set('/items/milk', '/actions/milking/cow');

        craftingPlanWalk.start([material('/items/hide', 'Hide'), material('/items/milk', 'Milk')]);

        expect(mocks.navigatedMarket).toEqual(market);
        expect(mocks.navigatedActions).toEqual(actions);
        expect(stripText()).toContain(text);
    });
});

describe('a craft that upgrades an item not yet in the bag', () => {
    beforeEach(() => {
        mocks.clientData = {
            actionDetailMap: {
                '/actions/cheese_boots': { outputItems: [{ itemHrid: '/items/cheese_boots', count: 1 }] },
                '/actions/azure_boots': { upgradeItemHrid: '/items/cheese_boots' },
            },
        };
    });

    const bootsWalk = (count) =>
        buildWalkSteps(
            craft('/items/azure_boots', 'Azure Boots', count, '/actions/azure_boots', count, [
                craft('/items/cheese_boots', 'Cheese Boots', count, '/actions/cheese_boots', count),
            ])
        );
    const queueCheese = (rows) => {
        mocks.currentActions = rows;
        mocks.wsHandlers.get('actions_updated')({ endCharacterActions: rows });
    };
    const next = () => strip().querySelector('[data-role="next"]');
    const copy = (itemLocationHrid, enhancementLevel = 0) => ({
        itemHrid: '/items/cheese_boots',
        itemLocationHrid,
        enhancementLevel,
        count: 1,
    });

    test('waits, says the item is ready, and only the press opens the craft', () => {
        craftingPlanWalk.start(bootsWalk(1));
        queueCheese([{ id: 'q1', actionHrid: '/actions/cheese_boots', hasMaxCount: true }]);
        next().click();
        expect(stripText()).toContain('Waiting for 1 cheese_boots, still being made');

        // Nearly the whole idle window passes, then a +3 copy arrives (a worn one would not do)
        vi.advanceTimersByTime(14 * 60_000);
        mocks.currentActions = [];
        mocks.bag = [copy('/item_locations/feet')];
        mocks.dmHandlers.get('items_updated')();
        expect(next().hidden).toBe(true);
        mocks.bag = [copy('/item_locations/inventory', 3)];
        mocks.dmHandlers.get('items_updated')();
        vi.advanceTimersByTime(5 * 60_000);

        expect(stripText()).toContain('1 cheese_boots is ready');
        expect(mocks.navigatedActions).toEqual(['/actions/cheese_boots']);
        next().click();
        expect(mocks.navigatedActions).toEqual(['/actions/cheese_boots', '/actions/azure_boots']);
        expect(stripText()).toContain('Step 2 of 2: Pick your +3 cheese_boots in the game');
    });

    test('a waiting step that was skipped does not keep an abandoned walk open', () => {
        // The upgrade item is being made by a row that is none of the walk's steps
        queueCheese([{ id: 'q1', actionHrid: '/actions/cheese_boots', hasMaxCount: true }]);
        craftingPlanWalk.start([
            buildWalkSteps(craft('/items/azure_boots', 'Azure Boots', 1, '/actions/azure_boots', 1))[0],
            step('/after'),
        ]);
        strip().querySelector('[data-role="skip"]').click();

        vi.advanceTimersByTime(20 * 60_000);

        expect(stripText()).toContain('long wait');
    });

    test('with only a +1 held, only a row that uses it counts as queued', () => {
        mocks.bag = [copy('/item_locations/inventory', 1)];
        craftingPlanWalk.start([
            buildWalkSteps(craft('/items/azure_boots', 'Azure Boots', 1, '/actions/azure_boots', 1))[0],
        ]);
        expect(stripText()).toContain('Pick your +1 cheese_boots');
        const row = (id, primaryItemHash) => ({ id, actionHrid: '/actions/azure_boots', primaryItemHash });

        queueCheese([row('r0', '')]);
        expect(stripText()).not.toContain('Queued');
        queueCheese([row('r1', '1::/item_locations/inventory::/items/cheese_boots::1')]);

        expect(stripText()).toContain('Queued ✓');
        expect(stripText()).not.toContain('remove it');
    });

    test.each([
        ['one of five held opens at once', 1, [], 'Step 2 of 2: craft 5 Azure Boots'],
        [
            'a +1 does not count while the queue makes a plain copy',
            1,
            [{ id: 'q', actionHrid: '/actions/cheese_boots', ordinal: 1, hasMaxCount: true }],
            'Waiting for 1 cheese_boots',
        ],
        [
            'a maker behind a row with no count never comes',
            0,
            [
                { id: 'g', actionHrid: '/actions/forage', ordinal: 1, hasMaxCount: false },
                { id: 'q', actionHrid: '/actions/cheese_boots', ordinal: 2, hasMaxCount: true },
            ],
            'nothing queued will make it',
        ],
    ])('%s', (_name, held, rows, words) => {
        mocks.bag = held ? [copy('/item_locations/inventory', rows.length)] : [];
        craftingPlanWalk.start(bootsWalk(5));
        queueCheese([...rows, { id: 'new', actionHrid: '/actions/cheese_boots', ordinal: 3, hasMaxCount: true }]);
        mocks.currentActions = rows;
        next().click();

        expect(stripText()).toContain(words);
    });
});

describe('gathering a material with Iron Cow Mode on', () => {
    const material = (itemHrid, itemName) => ({ key: `buy:${itemHrid}`, kind: 'buy', itemHrid, itemName, count: 2 });
    const press = (role) => strip().querySelector(`[data-role="${role}"]`).click();

    beforeEach(() => {
        mocks.settings.ironCow_enabled = true;
        mocks.gathering.set('/items/milk', '/actions/milking/cow');
    });

    test('a skipped source material leaves the craft that upgrades it saying what is missing', () => {
        mocks.clientData = { actionDetailMap: { '/actions/azure_boots': { upgradeItemHrid: '/items/cheese_boots' } } };

        craftingPlanWalk.start(
            buildWalkSteps(
                craft('/items/azure_boots', 'Azure Boots', 1, '/actions/azure_boots', 1, [
                    buy('/items/cheese_boots', 'Cheese Boots', 1),
                ])
            )
        );

        expect(stripText()).toContain('Skipped Cheese Boots');
        expect(stripText()).toContain('Missing 1 cheese_boots: nothing queued will make it');
        expect(mocks.navigatedActions).toEqual([]);
    });

    test('a spot above the character’s level is not opened', () => {
        mocks.clientData = {
            actionDetailMap: {
                '/actions/milking/cow': {
                    dropTable: [{ itemHrid: '/items/milk' }],
                    levelRequirement: { skillHrid: '/skills/milking', level: 25 },
                },
            },
        };
        mocks.skills = [{ skillHrid: '/skills/milking', level: 1 }];

        craftingPlanWalk.start([material('/items/milk', 'Milk'), material('/items/hide', 'Hide')]);

        expect(mocks.navigatedActions).toEqual([]);
        expect(stripText()).toContain('needs Milking 25');
    });

    test('one row at a gathering spot marks one of its materials queued, not all of them', () => {
        mocks.gathering.set('/items/hide', '/actions/milking/cow');
        craftingPlanWalk.start([material('/items/milk', 'Milk'), material('/items/hide', 'Hide')]);
        press('forward');
        mocks.currentActions = [{ id: 'g1', actionHrid: '/actions/milking/cow', hasMaxCount: true, maxCount: 2 }];
        mocks.wsHandlers.get('actions_updated')({ endCharacterActions: mocks.currentActions });

        press('back');

        expect(stripText()).toContain('Step 1 of 2: gather 2 Milk');
        expect(stripText()).not.toContain('already queued');
    });

    test('the get-it-yourself line survives the walk planning again before the next step', () => {
        const plan = () => [material('/items/hide', 'Hide'), material('/items/milk', 'Milk')];

        craftingPlanWalk.start(plan(), CRAFTING_PLAN_STARTER, { replan: plan });

        expect(stripText()).toContain('Skipped Hide: get it yourself. Step 2 of 2');
    });

    test('Skip on a gather already queued does not call it skipped, and one with no count says so', () => {
        craftingPlanWalk.start([material('/items/milk', 'Milk')]);
        mocks.currentActions = [{ id: 'g1', actionHrid: '/actions/milking/cow', hasMaxCount: false }];
        mocks.wsHandlers.get('actions_updated')({ endCharacterActions: mocks.currentActions });
        expect(stripText()).toContain('set a count');

        press('skip');

        expect(stripText()).toBe('Walk complete.');
    });
});

describe('the walk bar and count box', () => {
    test('a gather step fills the count box with the actions its drop table needs', () => {
        mocks.settings.ironCow_enabled = true;
        mocks.gathering.set('/items/milk', '/actions/milking/cow');
        mocks.clientData = {
            actionDetailMap: {
                '/actions/milking/cow': {
                    dropTable: [{ itemHrid: '/items/milk', dropRate: 1, minCount: 1, maxCount: 3 }],
                },
            },
        };
        const input = mountPanel('/actions/milking/cow');

        craftingPlanWalk.start([{ key: 'buy:/items/milk', kind: 'buy', itemHrid: '/items/milk', count: 20 }]);
        vi.advanceTimersByTime(500);

        expect(mocks.filled).toContainEqual({ input, value: 10 });
    });

    test('a craft line shows the number the count box gets', () => {
        craftingPlanWalk.start([{ ...step('/a'), count: 12, actions: 10, outputCount: 1 }]);
        expect(stripText()).toBe('Step 1 of 1: craft 10 X');
    });

    test.each([
        [true, '32px'],
        [false, ''],
    ])('on a touch screen %s its buttons are %s high at least', (touch, height) => {
        const spy = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: touch });

        craftingPlanWalk.start([step('/a')]);

        for (const role of ['skip', 'stop']) {
            expect(strip().querySelector(`[data-role="${role}"]`).style.minHeight).toBe(height);
        }
        spy.mockRestore();
    });
});

test.each([
    [
        'fewer',
        { hasMaxCount: true, maxCount: 20 },
        ['Queued ✓ craft 24 X', '20 queued, not the 24 filled in', 'may run short'],
    ],
    ['more', { hasMaxCount: true, maxCount: 25 }, ['Queued ✓ 25 × X']],
    ['no count', { hasMaxCount: false }, ['with no count, not the 24 filled in', 'will not stop by itself']],
])('a row with %s than typed is said as it is', (_case, row, said) => {
    craftingPlanWalk.start(
        [{ ...step('/a'), count: 24, actions: 24, verifyCount: true }, step('/b')],
        CRAFTING_PLAN_STARTER
    );
    mocks.wsHandlers.get('actions_updated')({ endCharacterActions: [{ id: 1, actionHrid: '/a', ...row }] });

    for (const part of said) expect(stripText()).toContain(part);
    expect(stripText().includes('may run short')).toBe(_case === 'fewer');
});

describe('the walk bar and the game’s action window', () => {
    let barRect;
    const rect = (top, bottom, left, right) => ({
        top,
        bottom,
        left,
        right,
        width: right - left,
        height: bottom - top,
    });
    const modal = () => document.querySelector('[class*="Modal_modal__"]');
    const openWindow = () =>
        document.body.insertAdjacentHTML(
            'beforeend',
            '<div class="Modal_modal__a"><div class="SkillActionDetail_skillActionDetail__a"></div></div>'
        );
    const press = (role) => strip().querySelector(`[data-role="${role}"]`).click();

    beforeEach(() => {
        barRect = rect(56, 100, 300, 700);
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this.id === 'mwi-crafting-walk-strip') return barRect;
            if (this.className.includes('Modal_modal__')) return rect(20, 748, 370, 650);
            return rect(0, 0, 0, 0);
        });
    });

    afterEach(() => vi.restoreAllMocks());

    test.each([
        ['at the top', [56, 100, 300, 700], 'mwi-walk-clear-top', '100px'],
        ['at the bottom', [600, 704, 8, 1016], 'mwi-walk-clear-bottom', `${768 - 600}px`],
        ['beside the window', [300, 344, 0, 360], null, ''],
    ])('a bar %s takes only its own side from the window', (_case, at, side, reserve) => {
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        barRect = rect(...at);
        openWindow();
        vi.advanceTimersByTime(400);

        expect([...modal().classList].filter((name) => name.startsWith('mwi-walk'))).toEqual(side ? [side] : []);
        expect(modal().style.getPropertyValue('--mwi-walk-reserve')).toBe(reserve);
        expect(Number(strip().style.zIndex)).toBeGreaterThanOrEqual(9000);
    });

    test('a bar dragged across the window is put back at its opening spot until the window closes', () => {
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        const opening = strip().style.top;
        strip().style.top = '360px';
        barRect = rect(360, 404, 300, 700);
        openWindow();
        vi.advanceTimersByTime(400);
        expect(strip().style.top).toBe(opening);

        modal().remove();
        vi.advanceTimersByTime(400);
        expect(strip().style.top).toBe('360px');
        expect(strip().style.zIndex).toBe('9100');
        expect(mocks.geometry.filter(([what]) => what === 'save')).toEqual([]);
    });

    test.each([
        ['towards the bar is set aside', 'translate(12px, -90px)', true],
        ['away from it is left', 'translate(12px, 90px)', false],
    ])('a window dragged %s', (_case, transform, aside) => {
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        openWindow();
        modal().style.transform = transform;
        vi.advanceTimersByTime(400);

        expect(modal().classList.contains('mwi-walk-clear-still')).toBe(aside);
        expect(modal().style.transform).toBe(transform);
    });

    const pointer = (node, type, x = 0, y = 0) =>
        node.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX: x, clientY: y }));

    test('the set-aside transform is off while the window’s drag bar is held, until after the release', () => {
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        openWindow();
        modal().insertAdjacentHTML('afterbegin', '<div class="mwi-drag-bar"></div>');
        modal().style.transform = 'translate(12px, -90px)';
        vi.advanceTimersByTime(400);
        const bar = modal().firstElementChild;
        // As Draggable Modals listens: on its bar for the press, on the document for the release
        const seen = [];
        const look = () => seen.push(modal().classList.contains('mwi-walk-clear-still'));
        bar.addEventListener('pointerdown', look);
        document.addEventListener('pointerup', look);

        pointer(bar, 'pointerdown');
        vi.advanceTimersByTime(400);
        look();
        pointer(bar, 'pointerup');
        document.removeEventListener('pointerup', look);
        expect(seen).toEqual([false, false, false]);

        vi.advanceTimersByTime(0);
        expect(modal().classList.contains('mwi-walk-clear-still')).toBe(true);
    });

    test('neither the spot a bar is dropped on the window nor the one it is docked at is saved', () => {
        HTMLElement.prototype.getBoundingClientRect.mockImplementation(function () {
            if (this.id === 'mwi-crafting-walk-strip') {
                const top = parseFloat(this.style.top) || 0;
                const left = parseFloat(this.style.left) || 0;
                return rect(top, top + 44, left, left + 400);
            }
            if (this.className.includes('Modal_modal__')) return rect(20, 748, 370, 650);
            return rect(0, 0, 0, 0);
        });
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        const opening = strip().style.top;
        openWindow();
        vi.advanceTimersByTime(400);
        const x = parseFloat(strip().style.left) + 10;
        const handle = strip().querySelector('[data-role="handle"]');

        pointer(handle, 'pointerdown', x, parseFloat(opening) + 10);
        pointer(handle, 'pointermove', x, 370);
        pointer(handle, 'pointerup', x, 370);
        vi.advanceTimersByTime(0);

        const saves = () => mocks.geometry.filter(([what]) => what === 'save');
        expect(saves()).toEqual([]);
        expect(strip().style.top).toBe(opening);
        // A click on the grip of the docked bar, the pointer shaking a little
        pointer(handle, 'pointerdown', x, parseFloat(opening) + 10);
        pointer(handle, 'pointermove', x + 1, parseFloat(opening) + 11);
        pointer(handle, 'pointerup', x + 1, parseFloat(opening) + 11);
        vi.advanceTimersByTime(0);
        expect(saves()).toEqual([]);
        modal().remove();
        vi.advanceTimersByTime(400);
        expect(strip().style.top).toBe('360px');
        // With no window to drop it on, a spot is the player's to keep
        pointer(handle, 'pointerdown', x, 370);
        pointer(handle, 'pointermove', x, 410);
        pointer(handle, 'pointerup', x, 410);
        expect(saves().map(([, , spot]) => spot.top)).toEqual([400]);
    });

    test.each([
        [
            'dragged by its own drag bar',
            (bar) => {
                pointer(bar, 'pointerdown', 500, 300);
                pointer(bar, 'pointermove', 500, 100);
                pointer(bar, 'pointerup', 500, 100);
                vi.advanceTimersByTime(0);
            },
        ],
        ['left where the bar allowed it', () => (modal().style.transform = 'translate(0px, -100px)')],
    ])('a window %s is still reachable once the bar is gone', (_case, move) => {
        // The window stands lower, and shorter, while the bar is at the top
        HTMLElement.prototype.getBoundingClientRect.mockImplementation(function () {
            if (this.id === 'mwi-crafting-walk-strip') return barRect;
            if (!this.className.includes('Modal_modal__')) return rect(0, 0, 0, 0);
            const natural = this.classList.contains('mwi-walk-clear-top') ? 100 : 30;
            const still = this.classList.contains('mwi-walk-clear-still');
            const y = still ? 0 : Number(this.style.transform.match(/,\s*(-?[\d.]+)px/)?.[1] || 0);
            return rect(natural + y, natural + y + 500, 370, 650);
        });
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        openWindow();
        modal().insertAdjacentHTML('afterbegin', '<div class="Modal_modalContent__a"><h2>Craft</h2></div>');
        draggableModals.initialized = true;
        draggableModals._makeDraggable(modal(), modal().firstElementChild);
        vi.advanceTimersByTime(400);

        move(modal().querySelector('.mwi-drag-bar'));
        press('stop');

        expect(modal().style.transform).toBe('translate(0px, -30px)');
        draggableModals.initialized = false;
        draggableModals.offsets = {};
    });

    test('the bar is over a panel raised during the walk, and under a game dialog that is no action window', () => {
        const other = document.body.appendChild(document.createElement('div'));
        registerFloatingPanel(other);
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);

        for (let raise = 0; raise < 120; raise++) bringPanelToFront(other);

        expect(Number(strip().style.zIndex)).toBeGreaterThan(Number(other.style.zIndex));
        document.body.insertAdjacentHTML('beforeend', '<div class="Modal_modal__b">Buy?</div>');
        vi.advanceTimersByTime(400);
        expect(strip().style.zIndex).toBe('150');
        unregisterFloatingPanel(other);
    });

    test.each([
        ['low enough to stay on screen beside the bar', -20, 'translate(0px, -20px)'],
        ['that would leave the screen beside the bar', -65, 'translate(0px, -40px)'],
    ])('a window placed at an offset %s', (_case, offset, shown) => {
        // The bar is low, so the window is shortened from below and stands higher; DM holds the saved offset on it
        barRect = rect(700, 744, 300, 700);
        HTMLElement.prototype.getBoundingClientRect.mockImplementation(function () {
            if (this.id === 'mwi-crafting-walk-strip') return barRect;
            if (!this.className.includes('Modal_modal__')) return rect(0, 0, 0, 0);
            const natural = this.classList.contains('mwi-walk-clear-bottom') ? 40 : 90;
            const y = Number(this.style.transform.match(/,\s*(-?[\d.]+)px/)?.[1] || 0);
            return rect(natural + y, natural + y + 500, 370, 650);
        });
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        openWindow();
        modal().style.transform = `translate(0px, ${offset}px)`;
        vi.advanceTimersByTime(800);

        expect(modal().style.transform).toBe(shown);

        press('stop');
        expect(modal().style.transform).toBe(`translate(0px, ${offset}px)`);
    });

    test('a finished walk gives the window back at once, and the next walk takes its room again', () => {
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        openWindow();
        vi.advanceTimersByTime(400);

        press('skip');

        expect(modal().className).toBe('Modal_modal__a');
        // In front of whatever else floats, so Dismiss can be reached
        expect(strip().style.zIndex).toBe('9100');
        craftingPlanWalk.start([step('/b')], CRAFTING_PLAN_STARTER);
        vi.advanceTimersByTime(400);
        expect(modal().className).toContain('mwi-walk-clear-top');
        // With the window gone the bar rests where the other panels do, not where its end line was raised to
        modal().remove();
        vi.advanceTimersByTime(400);
        expect(strip().style.zIndex).toBe('9100');
    });

    test.each([
        ['Stop', () => press('stop')],
        ['Dismiss after the walk is complete', () => [press('skip'), press('stop')]],
        ['turning the feature off', () => craftingPlanWalk.disable()],
    ])('%s gives the window its full height back', (_case, end) => {
        craftingPlanWalk.start([step('/a')], CRAFTING_PLAN_STARTER);
        openWindow();
        vi.advanceTimersByTime(400);
        expect(modal().className).toContain('mwi-walk-clear-top');

        end();
        vi.advanceTimersByTime(400);

        expect(strip()).toBeNull();
        expect(modal().className).toBe('Modal_modal__a');
        expect(modal().getAttribute('style') || '').toBe('');
        expect(document.getElementById('mwi-walk-window-clearance')).toBeNull();
    });
});

describe('back and forward between steps', () => {
    const press = (role) => strip().querySelector(`[data-role="${role}"]`).click();
    const arrow = (role) => strip().querySelector(`[data-role="${role}"]`);
    let rowId = 0;
    const queue = (actionHrid, maxCount = 5) =>
        mocks.wsHandlers.get('actions_updated')({
            endCharacterActions: [{ id: ++rowId, actionHrid, hasMaxCount: true, maxCount }],
        });
    /** The game redraws its panel for the opened action */
    const panel = (actionHrid) => {
        document.querySelector('[class*="SkillActionDetail_skillActionDetail"]')?.remove();
        mocks.panelActionHrid = actionHrid;
        document.body.insertAdjacentHTML(
            'beforeend',
            '<div class="SkillActionDetail_skillActionDetail__a"><input value="1" /></div>'
        );
        vi.advanceTimersByTime(200);
        return document.querySelector('input').value;
    };
    const three = () => ['/a', '/b', '/c'].map((hrid, at) => ({ ...step(hrid), count: at + 5, actions: at + 5 }));

    test.each([
        ['skipped', () => press('skip'), 'Step 1 of 3: craft 5 X', '5', 'Queued ✓ craft 5 X'],
        ['queued', () => [queue('/a'), press('next')], 'Step 1 of 3: Queued ✓ craft 5 X', '1', 'Queued ✓ 10 × X'],
    ])('back to a %s step opens it again', (_case, leave, line, typed, afterPress) => {
        craftingPlanWalk.start(three());
        expect(arrow('back').disabled).toBe(true);
        leave();

        press('back');

        expect(stripText()).toBe(line);
        expect(mocks.navigatedActions.at(-1)).toBe('/a');
        expect(panel('/a')).toBe(typed);
        queue('/a');
        expect(stripText()).toContain(afterPress);
    });

    test('a waiting step stays waiting while another is shown, and a row is credited to its own step', () => {
        const [first, second] = three();
        craftingPlanWalk.start([{ ...first, upgradeItemHrid: '/items/boot' }, second]);
        press('forward');
        press('back');
        expect(stripText()).toContain('Missing 1 boot');
        press('forward');
        mocks.navigatedActions = [];
        mocks.bag = [{ itemHrid: '/items/boot', itemLocationHrid: '/item_locations/inventory', count: 1 }];
        mocks.dmHandlers.get('items_updated')();
        expect(stripText()).toBe('Step 2 of 2: craft 6 X');
        expect(arrow('next').hidden).toBe(true);
        expect(mocks.navigatedActions).toEqual([]);

        queue('/a');
        expect(stripText()).toBe('Step 2 of 2: craft 6 X');
        press('back');

        expect(stripText()).toBe('Step 1 of 2: Queued ✓ craft 5 X');
        expect(mocks.navigatedActions.at(-1)).toBe('/a');
    });

    test('forward leaves a step open, and it gets its turn before the walk ends', () => {
        craftingPlanWalk.start(three());
        press('forward');
        press('forward');
        expect(arrow('forward').disabled).toBe(true);
        queue('/c');
        press('next');
        expect(stripText()).toBe('Step 1 of 3: craft 5 X');
        press('skip');
        expect(stripText()).toBe('Step 2 of 3: craft 6 X');

        queue('/b');

        expect(craftingPlanWalk.active).toBe(false);
        expect(stripText()).toContain('X was skipped');
        expect(arrow('arrows').style.display).toBe('none');
    });

    test('quick back and forward types only the shown step’s count, once its own panel is there', () => {
        craftingPlanWalk.start(three());
        press('forward');
        press('back');
        press('forward');

        expect(panel('/a')).toBe('1');
        expect(panel('/b')).toBe('6');
        expect(mocks.filled).toHaveLength(1);
    });

    test('forward in a walk that plans again does not type a count that rests on the step left open', () => {
        const [first, second] = three();
        // The second craft uses what the first makes
        const replan = (visited) => [first, second].filter((s) => s === first && !visited.some((v) => v.key === s.key));
        craftingPlanWalk.start([first, second], CRAFTING_PLAN_STARTER, { replan });

        press('forward');

        expect(stripText()).toBe('Step 2 of 2: craft X: nothing more of it can be queued now');
        expect(panel('/b')).toBe('1');
    });

    test('a late reply for the step left behind does not go over a count typed meanwhile', () => {
        const [first, second] = three();
        const replan = (visited) =>
            [first, { ...second, count: visited.some((v) => v.done) ? 9 : 2, actions: 9 }].filter(
                (s) => !visited.some((v) => v.key === s.key)
            );
        craftingPlanWalk.start([first, { ...second }], CRAFTING_PLAN_STARTER, { replan });
        press('forward');
        panel('/b');
        const input = document.querySelector('[class*="SkillActionDetail_skillActionDetail"] input');
        mocks.filled = [];
        input.value = '4';

        queue('/a');
        vi.advanceTimersByTime(2000);

        expect(stripText()).toContain('Step 2 of 2: craft 9 X');
        expect(mocks.filled).toEqual([]);
        expect(input.value).toBe('4');
    });

    test('a walk that plans again keeps what became of earlier steps and recounts an open one', () => {
        const [first, second] = three();
        const replan = (visited) =>
            [{ ...first, count: 2, actions: 2 }, { ...second }].filter((s) => !visited.some((v) => v.key === s.key));
        craftingPlanWalk.start([first, second], CRAFTING_PLAN_STARTER, { replan });
        press('skip');

        press('back');

        expect(stripText()).toBe('Step 1 of 2: craft 2 X');
        expect(panel('/a')).toBe('2');
    });
});
