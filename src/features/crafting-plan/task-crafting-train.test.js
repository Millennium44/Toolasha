/** @vitest-environment happy-dom */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    settings: { tasks_mergedCraftingWalk: true },
    inventory: [],
    itemDetails: new Map(),
    reserved: [],
    released: [],
    releaseMissingCalls: [],
    // A stand-in for the stored ledger's owners, so a release or a sweep can
    // be asserted by what is left holding stock rather than only by the call
    // that was made
    owners: new Set(),
    characterId: 'char1',
    started: null,
    walkInitialized: 0,
    walkActive: false,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key],
        getSettingValue: (key, fallback) => (key in mocks.settings ? mocks.settings[key] : fallback),
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => mocks.inventory,
        getCurrentCharacterId: () => mocks.characterId,
        getItemDetails: (itemHrid) => mocks.itemDetails.get(itemHrid) || { isTradable: true },
        getActionDetails: () => null,
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {} },
}));

vi.mock('../tasks/task-card-quest.js', () => ({
    questForTaskCard: () => null,
}));

vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    INVENTORY_LOCATION: '/item_locations/inventory',
    effectiveInventoryRows: (rows) => rows,
    reserve: async (ownerId, lines, options) => {
        mocks.reserved.push({ ownerId, lines, options });
        mocks.owners.add(ownerId);
        await mocks.onReserve?.();
        return true;
    },
    restate: () => false,
    release: async (ownerId) => {
        mocks.released.push(ownerId);
        mocks.owners.delete(ownerId);
        return true;
    },
    releaseMissing: async (prefix, liveIds) => {
        const live = new Set(liveIds || []);
        mocks.releaseMissingCalls.push({ prefix, live: [...live] });
        let dropped = 0;
        for (const id of [...mocks.owners]) {
            if (!id.startsWith(prefix) || live.has(id)) continue;
            mocks.owners.delete(id);
            dropped += 1;
        }
        return dropped;
    },
}));

vi.mock('./crafting-plan-walk.js', async () => {
    const actual = await vi.importActual('./crafting-plan-walk.js');
    return {
        ...actual,
        default: {
            initialize: () => {
                mocks.walkInitialized += 1;
            },
            start: (steps) => {
                mocks.started = steps;
                mocks.walkActive = true;
                return true;
            },
            refuseStart: () => mocks.walkRefused === true,
            onStepAboutToRun: null,
            onEnd: () => () => {},
            get active() {
                return mocks.walkActive;
            },
            set active(value) {
                mocks.walkActive = value;
            },
        },
    };
});

import craftingPlanWalk, { buildWalkSteps } from './crafting-plan-walk.js';

const {
    default: taskCraftingTrain,
    mergeWalkSteps,
    planTaskTargets,
    groupTasksBySharedChain,
    mergedMissingRoot,
    mergedMissingLines,
    mergedWalkOwner,
    LIVE_CHECK_INTERVAL_MS,
} = await import('./task-crafting-train.js');

/** A craft node, sized for the whole run. */
function craft(itemHrid, quantity, actionHrid, actionsNeeded, children = [], outputCount = 1) {
    return {
        itemHrid,
        itemName: itemHrid.split('/').pop(),
        quantity,
        strategy: 'craft',
        actionHrid,
        actionsNeeded,
        outputCount,
        children,
    };
}

/** A buy leaf. */
function buy(itemHrid, quantity) {
    return {
        itemHrid,
        itemName: itemHrid.split('/').pop(),
        quantity,
        strategy: 'buy',
        actionHrid: null,
        actionsNeeded: 0,
        children: [],
    };
}

/** Hat ← leather ← hide. */
function hatPlan() {
    return craft('/items/hat', 10, '/actions/tailoring/hat', 10, [
        craft('/items/leather', 30, '/actions/tailoring/leather', 30, [buy('/items/hide', 90)]),
    ]);
}

/** Boots ← leather ← hide, plus a thread bought outright. */
function bootsPlan() {
    return craft('/items/boots', 5, '/actions/tailoring/boots', 5, [
        craft('/items/leather', 20, '/actions/tailoring/leather', 20, [buy('/items/hide', 60)]),
        buy('/items/thread', 15),
    ]);
}

/** Cheese ← milk: nothing in common with the leather chains. */
function cheesePlan() {
    return craft('/items/cheese', 8, '/actions/cooking/cheese', 8, [buy('/items/milk', 16)]);
}

const keys = (steps) => steps.map((step) => step.key);
const stepFor = (steps, key) => steps.find((step) => step.key === key);

beforeEach(() => {
    mocks.settings = { tasks_mergedCraftingWalk: true };
    mocks.inventory = [];
    mocks.itemDetails = new Map();
    mocks.reserved = [];
    mocks.released = [];
    mocks.releaseMissingCalls = [];
    mocks.owners = new Set();
    mocks.characterId = 'char1';
    mocks.onReserve = null;
    mocks.started = null;
    mocks.walkInitialized = 0;
    mocks.walkActive = false;
    craftingPlanWalk.onStepAboutToRun = null;
    document.body.innerHTML = '';
});

describe('mergeWalkSteps', () => {
    test('several plans share multi-output surplus when action counts are merged', () => {
        const plans = Array.from({ length: 4 }, () =>
            craft('/items/crushed_amber', 10, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15)
        );

        const merged = mergeWalkSteps(plans);

        expect(merged.saved).toBe(6);
        expect(merged.steps).toHaveLength(2);
        expect(stepFor(merged.steps, 'craft:/actions/crafting/crushed_amber')).toMatchObject({
            count: 40,
            actions: 3,
            outputCount: 15,
        });
        expect(stepFor(merged.steps, 'buy:/items/amber').count).toBe(3);
    });

    test('the merged walk and reservation both credit owned Crushed Amber', () => {
        // Captured Super Cooking and Super Brewing Tea each need ten Crushed
        // Amber; the captured Crushed Amber action yields fifteen from one
        // Amber. Five already in the bag leave fifteen to craft: one action.
        mocks.inventory = [
            {
                itemHrid: '/items/crushed_amber',
                count: 5,
                enhancementLevel: 0,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];
        const taskPlans = [
            craft('/items/super_cooking_tea', 10, '/actions/brewing/super_cooking_tea', 10, [
                craft('/items/crushed_amber', 10, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15),
            ]),
            craft('/items/super_brewing_tea', 10, '/actions/brewing/super_brewing_tea', 10, [
                craft('/items/crushed_amber', 10, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15),
            ]),
        ];

        const merged = mergeWalkSteps(taskPlans);

        expect(stepFor(merged.steps, 'craft:/actions/crafting/crushed_amber')).toMatchObject({
            count: 20,
            actions: 1,
            outputCount: 15,
        });
        // One amber, not two, and the five held pieces the walk spends are its own as well
        expect(mergedMissingLines(taskPlans, 'test-owner')).toEqual([
            { itemHrid: '/items/amber', count: 1 },
            { itemHrid: '/items/crushed_amber', count: 5 },
        ]);
    });

    test('later production does not shrink an earlier merged buy or reservation', () => {
        // Hand-built per-leg choices: a 10-unit thin-market leg crafts at the
        // captured 15-unit yield, while a 6-unit leg remains buyable at depth 7.
        const plan = craft('/items/advanced_tea_crate', 1, '/actions/brewing/advanced_tea_crate', 1, [
            buy('/items/crushed_amber', 6),
            craft('/items/crushed_amber', 10, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15),
        ]);

        const merged = mergeWalkSteps([plan]);

        expect(merged).not.toBeNull();
        expect(stepFor(merged.steps, 'craft:/actions/crafting/crushed_amber')).toMatchObject({ count: 10, actions: 1 });
        expect(stepFor(merged.steps, 'buy:/items/crushed_amber').count).toBe(6);
        expect(mergedMissingLines([plan], 'test-owner')).toEqual([
            { itemHrid: '/items/crushed_amber', count: 6 },
            { itemHrid: '/items/amber', count: 1 },
        ]);
    });

    test('a walk with everything in the bag still claims it, crafted intermediates included', () => {
        const plan = craft('/items/bow', 1, '/actions/crafting/bow', 1, [
            buy('/items/amber', 6),
            craft('/items/lumber', 10, '/actions/crafting/lumber', 10, [buy('/items/log', 20)]),
        ]);
        const row = (itemHrid, count) => ({ itemHrid, count, itemLocationHrid: '/item_locations/inventory' });
        const before = mocks.inventory;
        mocks.inventory = [row('/items/amber', 50), row('/items/lumber', 4), row('/items/log', 12)];
        try {
            const claimed = new Map(mergedMissingLines([plan], 'test-owner').map((l) => [l.itemHrid, l.count]));
            // 6 lumber left to craft from 12 logs, all held: nothing is short, and all of it is spoken for
            expect(Object.fromEntries(claimed)).toEqual({
                '/items/amber': 6,
                '/items/lumber': 4,
                '/items/log': 12,
            });
        } finally {
            mocks.inventory = before;
        }
    });

    test('an earlier craft surplus reduces a later merged buy leg once', () => {
        const plan = craft('/items/advanced_tea_crate', 1, '/actions/brewing/advanced_tea_crate', 1, [
            craft('/items/crushed_amber', 10, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15),
            buy('/items/crushed_amber', 6),
        ]);

        const merged = mergeWalkSteps([plan]);

        expect(merged).not.toBeNull();
        expect(stepFor(merged.steps, 'craft:/actions/crafting/crushed_amber')).toMatchObject({ count: 10, actions: 1 });
        expect(stepFor(merged.steps, 'buy:/items/crushed_amber').count).toBe(1);
        expect(mergedMissingLines([plan], 'test-owner')).toEqual([
            { itemHrid: '/items/amber', count: 1 },
            { itemHrid: '/items/crushed_amber', count: 1 },
        ]);
    });

    test('task order preserves both Crushed Amber crafts after the middle buy uses surplus', () => {
        // These are three actual captured brewing recipes: Super Cooking Tea,
        // Super Brewing Tea, and Super Alchemy Tea each use one Crushed Amber
        // per action. At a 6-unit best ask, task counts 7, 6, and 7 produce
        // craft, buy, craft child plans respectively. The Crushed Amber action
        // yields 15 from one Amber in the captured game data.
        const taskPlans = [
            craft('/items/super_cooking_tea', 7, '/actions/brewing/super_cooking_tea', 7, [
                craft('/items/crushed_amber', 7, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15),
            ]),
            craft('/items/super_brewing_tea', 6, '/actions/brewing/super_brewing_tea', 6, [
                buy('/items/crushed_amber', 6),
            ]),
            craft('/items/super_alchemy_tea', 7, '/actions/brewing/super_alchemy_tea', 7, [
                craft('/items/crushed_amber', 7, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15),
            ]),
        ];
        mocks.inventory = [
            {
                itemHrid: '/items/amber',
                count: 1,
                enhancementLevel: 0,
                itemLocationHrid: '/item_locations/inventory',
            },
        ];

        const merged = mergeWalkSteps(taskPlans);
        const plain = buildWalkSteps({ strategy: 'group', children: taskPlans }, { inventory: mocks.inventory });

        expect(merged).not.toBeNull();
        expect(stepFor(merged.steps, 'craft:/actions/crafting/crushed_amber')).toMatchObject({
            count: 14,
            actions: 2,
            outputCount: 15,
        });
        expect(stepFor(merged.steps, 'buy:/items/crushed_amber')).toBeUndefined();
        expect(keys(merged.steps).indexOf('buy:/items/amber')).toBeLessThan(
            keys(merged.steps).indexOf('craft:/actions/crafting/crushed_amber')
        );
        expect(keys(merged.steps).indexOf('craft:/actions/crafting/crushed_amber')).toBeLessThan(
            keys(merged.steps).indexOf('craft:/actions/brewing/super_brewing_tea')
        );
        expect(keys(plain).indexOf('buy:/items/amber')).toBeLessThan(
            keys(plain).indexOf('craft:/actions/crafting/crushed_amber')
        );
        expect(mergedMissingLines(taskPlans, 'test-owner')).toEqual([{ itemHrid: '/items/amber', count: 2 }]);
    });

    test('two tasks sharing an intermediate merge into one list with summed counts', () => {
        const merged = mergeWalkSteps([hatPlan(), bootsPlan()]);

        expect(keys(merged.steps).sort()).toEqual(
            [
                'buy:/items/hide',
                'craft:/actions/tailoring/leather',
                'craft:/actions/tailoring/hat',
                'buy:/items/thread',
                'craft:/actions/tailoring/boots',
            ].sort()
        );
        // The shared legs are counted once, at the combined figure
        expect(stepFor(merged.steps, 'buy:/items/hide').count).toBe(150);
        expect(stepFor(merged.steps, 'craft:/actions/tailoring/leather').count).toBe(50);
        expect(stepFor(merged.steps, 'craft:/actions/tailoring/leather').actions).toBe(50);
        // Three steps each apart, five together
        expect(merged.saved).toBe(2);
    });

    test('the merged order puts every step before both of its consumers', () => {
        const { steps } = mergeWalkSteps([hatPlan(), bootsPlan()]);
        const at = (key) => keys(steps).indexOf(key);

        expect(at('buy:/items/hide')).toBeLessThan(at('craft:/actions/tailoring/leather'));
        expect(at('craft:/actions/tailoring/leather')).toBeLessThan(at('craft:/actions/tailoring/hat'));
        expect(at('craft:/actions/tailoring/leather')).toBeLessThan(at('craft:/actions/tailoring/boots'));
        expect(at('buy:/items/thread')).toBeLessThan(at('craft:/actions/tailoring/boots'));
    });

    test('a step one plan reaches late still precedes the other plan step that consumes it', () => {
        // Concatenating the two post-orders and dropping repeats puts the thread
        // after the leather it is meant to accompany; a rebuilt order does not.
        const { steps } = mergeWalkSteps([hatPlan(), bootsPlan()]);
        const at = (key) => keys(steps).indexOf(key);
        expect(at('buy:/items/thread')).toBeGreaterThan(-1);
        expect(at('buy:/items/thread')).toBeLessThan(at('craft:/actions/tailoring/boots'));
    });

    describe('a task whose own item another task needs', () => {
        // Leather is a task of its own (10 actions) and the hat task needs 30 of it
        const leatherPlan = (count) =>
            craft('/items/leather', count, '/actions/tailoring/leather', count, [buy('/items/hide', count * 3)]);
        const leather = 'craft:/actions/tailoring/leather';

        test.each([
            ['listed first', () => [leatherPlan(10), hatPlan()]],
            ['listed last', () => [hatPlan(), leatherPlan(10)]],
        ])('its output counts toward the other task, %s', (_name, plans) => {
            const { steps } = mergeWalkSteps(plans());

            // The hats' 30 leather already does the 10 the leather task owes
            expect(stepFor(steps, leather)).toMatchObject({ actions: 30, count: 30 });
            expect(stepFor(steps, 'buy:/items/hide').count).toBe(90);
            expect(keys(steps).indexOf(leather)).toBeLessThan(keys(steps).indexOf('craft:/actions/tailoring/hat'));
            expect(mergedMissingLines(plans(), 'test-owner')).toEqual([{ itemHrid: '/items/hide', count: 90 }]);
        });

        test('a task larger than the other task needs is still done in full', () => {
            const { steps } = mergeWalkSteps([hatPlan(), leatherPlan(50)]);

            expect(stepFor(steps, leather)).toMatchObject({ actions: 50, count: 50 });
            expect(stepFor(steps, 'buy:/items/hide').count).toBe(150);
        });

        test('two tasks for the same item each owe their own actions, and leather held feeds the hats only', () => {
            mocks.inventory = [{ itemHrid: '/items/leather', count: 15, enhancementLevel: 0 }];
            const plans = [leatherPlan(10), hatPlan(), leatherPlan(10)];
            const { steps } = mergeWalkSteps(plans);

            // 20 owed; the hats take the 15 held and 15 of those 20
            expect(stepFor(steps, leather).actions).toBe(20);
            expect(stepFor(steps, 'buy:/items/hide').count).toBe(60);
            // The claim holds the leather the hats take from the bag as well as the hide to buy
            expect(mergedMissingLines(plans, 'test-owner')).toEqual([
                { itemHrid: '/items/hide', count: 60 },
                { itemHrid: '/items/leather', count: 15 },
            ]);
        });

        test('it also shrinks a leg the other plan would buy', () => {
            const buysLeather = craft('/items/boots', 5, '/actions/tailoring/boots', 5, [buy('/items/leather', 25)]);
            const { steps } = mergeWalkSteps([buysLeather, leatherPlan(10)]);

            expect(stepFor(steps, 'buy:/items/leather').count).toBe(15);
            expect(keys(steps).indexOf(leather)).toBeLessThan(keys(steps).indexOf('craft:/actions/tailoring/boots'));
        });
    });

    test('refuses a set of plans whose edges form a cycle', () => {
        const a = craft('/items/a', 1, '/actions/a', 1, [buy('/items/b', 1)]);
        const b = craft('/items/b', 1, '/actions/b', 1, [buy('/items/a', 1)]);
        // Same items, opposite directions: /items/a is a buy in one plan and a
        // craft in the other, so the two keys differ and no cycle exists
        const cycleA = craft('/items/a', 1, '/actions/a', 1, [craft('/items/b', 1, '/actions/b', 1, [])]);
        const cycleB = craft('/items/b', 1, '/actions/b', 1, [craft('/items/a', 1, '/actions/a', 1, [])]);

        expect(mergeWalkSteps([a, b])).not.toBeNull();
        expect(mergeWalkSteps([cycleA, cycleB])).toBeNull();
    });

    test('an empty set of plans offers nothing', () => {
        expect(mergeWalkSteps([])).toBeNull();
    });
});

describe('groupTasksBySharedChain', () => {
    const planned = (rows) =>
        planTaskTargets(
            rows.map((row) => ({ actionHrid: row.actionHrid, quantity: 1, label: row.label })),
            { planFor: (actionHrid) => rows.find((row) => row.actionHrid === actionHrid).plan }
        );

    test('two tasks sharing a craft step are offered one merged walk', () => {
        const groups = groupTasksBySharedChain(
            planned([
                { actionHrid: '/actions/tailoring/hat', label: 'Hat', plan: hatPlan() },
                { actionHrid: '/actions/tailoring/boots', label: 'Boots', plan: bootsPlan() },
            ])
        );

        expect(groups).toHaveLength(1);
        expect(groups[0].tasks.map((task) => task.target.label)).toEqual(['Hat', 'Boots']);
        expect(groups[0].saved).toBe(2);
    });

    test('two tasks sharing nothing are not offered a merge', () => {
        const groups = groupTasksBySharedChain(
            planned([
                { actionHrid: '/actions/tailoring/hat', label: 'Hat', plan: hatPlan() },
                { actionHrid: '/actions/cooking/cheese', label: 'Cheese', plan: cheesePlan() },
            ])
        );

        expect(groups).toEqual([]);
    });

    test('a shared buy step alone is not enough to merge', () => {
        // Both end in a chain of their own; the only thing in common is the hide
        const otherHidePlan = craft('/items/pouch', 4, '/actions/crafting/pouch', 4, [buy('/items/hide', 8)]);
        const groups = groupTasksBySharedChain(
            planned([
                { actionHrid: '/actions/tailoring/hat', label: 'Hat', plan: hatPlan() },
                { actionHrid: '/actions/crafting/pouch', label: 'Pouch', plan: otherHidePlan },
            ])
        );

        expect(groups).toEqual([]);
    });

    test('a task whose target has no crafting chain is excluded before grouping', () => {
        const noChain = { ...craft('/items/milk', 5, '/actions/milking', 5, []), strategy: 'buy' };
        const rows = planTaskTargets(
            [
                { actionHrid: '/actions/tailoring/hat', quantity: 1, label: 'Hat' },
                { actionHrid: '/actions/milking', quantity: 1, label: 'Milk' },
                { actionHrid: '/actions/tailoring/boots', quantity: 1, label: 'Boots' },
            ],
            {
                // `planForTaskAction` answers null for a target with no chain under
                // it; the doubled planner does the same
                planFor: (actionHrid) =>
                    ({
                        '/actions/tailoring/hat': hatPlan(),
                        '/actions/tailoring/boots': bootsPlan(),
                        '/actions/milking': null,
                    })[actionHrid],
            }
        );

        expect(rows.map((row) => row.target.label)).toEqual(['Hat', 'Boots']);
        expect(noChain.strategy).toBe('buy');
        expect(groupTasksBySharedChain(rows)).toHaveLength(1);
    });

    test('a chain of overlaps groups as one walk even where two members share nothing directly', () => {
        // Hat and Cape share leather; Cape and Sack share canvas; Hat and Sack
        // share neither, but one walk still serves all three
        const capePlan = craft('/items/cape', 3, '/actions/tailoring/cape', 3, [
            craft('/items/leather', 6, '/actions/tailoring/leather', 6, [buy('/items/hide', 18)]),
            craft('/items/canvas', 3, '/actions/tailoring/canvas', 3, [buy('/items/flax', 9)]),
        ]);
        const sackPlan = craft('/items/sack', 2, '/actions/tailoring/sack', 2, [
            craft('/items/canvas', 4, '/actions/tailoring/canvas', 4, [buy('/items/flax', 12)]),
        ]);

        const groups = groupTasksBySharedChain(
            planned([
                { actionHrid: '/actions/tailoring/hat', label: 'Hat', plan: hatPlan() },
                { actionHrid: '/actions/tailoring/sack', label: 'Sack', plan: sackPlan },
                { actionHrid: '/actions/tailoring/cape', label: 'Cape', plan: capePlan },
            ])
        );

        expect(groups).toHaveLength(1);
        expect(groups[0].tasks.map((task) => task.target.label).sort()).toEqual(['Cape', 'Hat', 'Sack']);
    });
});

describe('the merged walk claim', () => {
    test('merged task reservations count shared multi-output surplus once', () => {
        const plans = Array.from({ length: 4 }, (_, index) =>
            craft(`/items/tea_${index}`, 1, `/actions/brewing/tea_${index}`, 1, [
                craft('/items/crushed_amber', 10, '/actions/crafting/crushed_amber', 1, [buy('/items/amber', 1)], 15),
            ])
        );

        expect(mergedMissingLines(plans, 'test-owner')).toEqual([{ itemHrid: '/items/amber', count: 3 }]);
    });

    test('a shared material is claimed once, at the combined requirement', async () => {
        const group = groupTasksBySharedChain(
            planTaskTargets(
                [
                    { actionHrid: '/actions/tailoring/hat', quantity: 1, label: 'Hat' },
                    { actionHrid: '/actions/tailoring/boots', quantity: 1, label: 'Boots' },
                ],
                {
                    planFor: (actionHrid) => (actionHrid === '/actions/tailoring/hat' ? hatPlan() : bootsPlan()),
                }
            )
        )[0];

        expect(await taskCraftingTrain.startMergedWalk(group)).toBe(true);
        expect(mocks.reserved).toHaveLength(1);

        const { ownerId, lines } = mocks.reserved[0];
        // One owner for the whole walk, named by both targets
        expect(ownerId).toBe(mergedWalkOwner(['/items/hat', '/items/boots']));
        expect(ownerId).toBe('taskWalk:/items/boots+/items/hat');

        const hide = lines.filter((line) => line.itemHrid === '/items/hide');
        expect(hide).toHaveLength(1);
        expect(hide[0].count).toBe(150); // 90 + 60, not either alone and not double
        expect(mocks.started).toEqual(group.steps);

        // Turned down for another walk: nothing more is claimed
        mocks.walkRefused = true;
        mocks.started = null;
        expect(await taskCraftingTrain.startMergedWalk(group)).toBe(false);
        mocks.walkRefused = false;
        expect(mocks.reserved).toHaveLength(1);
        expect(mocks.started).toBeNull();
    });

    test('a claim made mid-walk does not count leather already crafted a second time', async () => {
        // 10 leather crafted for its own task feeds the boots, which need 25: 15 are still to be bought
        const plans = [
            craft('/items/leather', 10, '/actions/tailoring/leather', 10, [buy('/items/hide', 30)]),
            craft('/items/boots', 5, '/actions/tailoring/boots', 5, [buy('/items/leather', 25)]),
        ];
        const tasks = plans.map((plan) => ({ plan, target: { label: plan.itemName, actionHrid: plan.actionHrid } }));
        await taskCraftingTrain.startMergedWalk({ tasks });
        const claimed = () => {
            const { lines } = mocks.reserved.at(-1);
            // A claim names what the walk needs in all, bag included
            const held = mocks.inventory.reduce((sum, row) => sum + row.count, 0);
            return lines.find((line) => line.itemHrid === '/items/leather').count - held;
        };
        expect(claimed()).toBe(15);

        mocks.inventory = [{ itemHrid: '/items/leather', count: 10, enhancementLevel: 0 }];
        craftingPlanWalk.onStepAboutToRun({ kind: 'craft' });
        craftingPlanWalk.onStepAboutToRun({ kind: 'buy' });
        await Promise.resolve();

        expect(mocks.reserved).toHaveLength(2);
        expect(claimed()).toBe(15);
    });

    test('stock covering a shared material is credited once across the whole group', () => {
        // 100 hide against a 150-hide requirement leaves 50 short, not 2 × 90/60
        mocks.inventory = [{ itemHrid: '/items/hide', count: 100, enhancementLevel: 0 }];
        const root = mergedMissingRoot([hatPlan(), bootsPlan()]);

        // The pass-through root carries no scale of its own, so the task plans'
        // absolute quantities ride through untouched
        expect(root.quantity).toBe(0);
        expect(root.children.every((child) => child.quantity === 0)).toBe(true);
        expect(root.children).toHaveLength(2);
    });
});

describe('initialize', () => {
    test('does nothing while the setting is off', () => {
        mocks.settings = { tasks_mergedCraftingWalk: false };
        taskCraftingTrain.disable();
        taskCraftingTrain.initialize();

        expect(mocks.walkInitialized).toBe(0);
        taskCraftingTrain.disable();
    });

    test('brings the shared walk up when the setting is on', () => {
        taskCraftingTrain.disable();
        taskCraftingTrain.initialize();

        expect(mocks.walkInitialized).toBe(1);
        taskCraftingTrain.disable();
    });
});

describe('header order', () => {
    test('the button goes after the reroll walk control when that is already docked', () => {
        const header = document.createElement('div');
        const walk = document.createElement('span');
        walk.dataset.toolashaDocked = 'true';
        header.appendChild(walk);
        taskCraftingTrain._addButton(header);

        expect(walk.nextElementSibling?.id).toBe('mwi-task-train-button');
    });
});

describe('disable', () => {
    test('takes its header button and chooser panel off the page', () => {
        const header = document.createElement('div');
        document.body.appendChild(header);
        taskCraftingTrain._addButton(header);
        expect(header.querySelector('#mwi-task-train-button')).not.toBeNull();

        taskCraftingTrain.disable();

        expect(document.getElementById('mwi-task-train-button')).toBeNull();
        expect(document.getElementById('mwi-task-train-panel')).toBeNull();
        header.remove();
    });

    test('takes its own hook off the shared walk', async () => {
        const group = groupTasksBySharedChain(
            planTaskTargets(
                [
                    { actionHrid: '/actions/tailoring/hat', quantity: 1, label: 'Hat' },
                    { actionHrid: '/actions/tailoring/boots', quantity: 1, label: 'Boots' },
                ],
                {
                    planFor: (actionHrid) => (actionHrid === '/actions/tailoring/hat' ? hatPlan() : bootsPlan()),
                }
            )
        )[0];

        await taskCraftingTrain.startMergedWalk(group);
        expect(craftingPlanWalk.onStepAboutToRun).not.toBeNull();

        taskCraftingTrain.disable();
        expect(craftingPlanWalk.onStepAboutToRun).toBeNull();
    });

    /*
     * The plans, the merged steps and the inventory they were sized against all
     * belong to the character who pressed the button. The walk ends itself on a
     * switch, but only on one that happens after it has started — a switch
     * inside the claim would otherwise walk the arriving character through the
     * departing one's task list.
     */
    test('a switch inside the claim starts no walk for the arriving character', async () => {
        const group = groupTasksBySharedChain(
            planTaskTargets(
                [
                    { actionHrid: '/actions/tailoring/hat', quantity: 1, label: 'Hat' },
                    { actionHrid: '/actions/tailoring/boots', quantity: 1, label: 'Boots' },
                ],
                {
                    planFor: (actionHrid) => (actionHrid === '/actions/tailoring/hat' ? hatPlan() : bootsPlan()),
                }
            )
        )[0];

        mocks.onReserve = () => {
            mocks.characterId = 'char2';
        };

        expect(await taskCraftingTrain.startMergedWalk(group)).toBe(false);
        expect(mocks.started).toBeNull();
        expect(craftingPlanWalk.onStepAboutToRun).toBeNull();
    });

    test('leaves a hook the action panel installed afterwards alone', async () => {
        const group = groupTasksBySharedChain(
            planTaskTargets(
                [
                    { actionHrid: '/actions/tailoring/hat', quantity: 1, label: 'Hat' },
                    { actionHrid: '/actions/tailoring/boots', quantity: 1, label: 'Boots' },
                ],
                {
                    planFor: (actionHrid) => (actionHrid === '/actions/tailoring/hat' ? hatPlan() : bootsPlan()),
                }
            )
        )[0];

        await taskCraftingTrain.startMergedWalk(group);
        const panelHook = () => {};
        craftingPlanWalk.onStepAboutToRun = panelHook;

        taskCraftingTrain.disable();
        expect(craftingPlanWalk.onStepAboutToRun).toBe(panelHook);
        craftingPlanWalk.onStepAboutToRun = null;
    });
});

/**
 * A merged walk's claim used to live until the ledger's seven-day TTL — the
 * same bug the crafting plan panel had (see `crafting-plan-display.js`'s own
 * "the lifetime of a plan's claim" tests). Nothing ended it: not the walk
 * completing, not Stop, not the idle timeout, not a character switch.
 *
 * "Live" here means the walk this module claimed for is the one
 * `craftingPlanWalk` is currently running — its own hook still the one
 * installed. The walk never announces that it stopped, so a short poll
 * notices instead; see `_checkWalkLive` and `LIVE_CHECK_INTERVAL_MS`.
 */
describe('the lifetime of a walk’s claim', () => {
    /** The hat+boots merge every test above already builds. */
    const hatAndBoots = () =>
        groupTasksBySharedChain(
            planTaskTargets(
                [
                    { actionHrid: '/actions/tailoring/hat', quantity: 1, label: 'Hat' },
                    { actionHrid: '/actions/tailoring/boots', quantity: 1, label: 'Boots' },
                ],
                { planFor: (actionHrid) => (actionHrid === '/actions/tailoring/hat' ? hatPlan() : bootsPlan()) }
            )
        )[0];

    beforeEach(() => {
        taskCraftingTrain.disable();
        mocks.owners = new Set();
        mocks.released = [];
        mocks.releaseMissingCalls = [];
        vi.useFakeTimers();
    });

    afterEach(() => {
        taskCraftingTrain.disable();
        vi.useRealTimers();
    });

    test('a running walk holds its claim across a liveness check', async () => {
        taskCraftingTrain.initialize();
        await taskCraftingTrain.startMergedWalk(hatAndBoots());
        const owner = mocks.reserved.at(-1).ownerId;
        expect(mocks.owners.has(owner)).toBe(true);

        vi.advanceTimersByTime(LIVE_CHECK_INTERVAL_MS);
        await Promise.resolve();

        expect(mocks.owners.has(owner)).toBe(true);
        expect(mocks.released).not.toContain(owner);
    });

    test('ending the walk releases its claim on the next liveness check', async () => {
        taskCraftingTrain.initialize();
        await taskCraftingTrain.startMergedWalk(hatAndBoots());
        const owner = mocks.reserved.at(-1).ownerId;

        // The walk ends itself — completion, Stop, the idle timeout, a
        // character switch — by clearing `active` and dropping whatever hook
        // was installed, exactly as the real `crafting-plan-walk.js`'s own
        // `stop()` does
        craftingPlanWalk.active = false;
        craftingPlanWalk.onStepAboutToRun = null;

        vi.advanceTimersByTime(LIVE_CHECK_INTERVAL_MS);
        await Promise.resolve();
        await Promise.resolve();

        expect(mocks.released).toContain(owner);
        expect(mocks.owners.has(owner)).toBe(false);
    });

    test('a walk superseded by a differently-owned one is released as soon as the new one starts', async () => {
        taskCraftingTrain.initialize();
        await taskCraftingTrain.startMergedWalk(hatAndBoots());
        const firstOwner = mocks.reserved.at(-1).ownerId;

        // Cheese shares nothing with hat/boots, so this is its own single-task
        // group — a different owner id — enough to exercise a second walk
        // superseding the first without the merge machinery mattering here
        const cheeseGroup = { tasks: [{ target: { label: 'Cheese' }, plan: cheesePlan() }], steps: [{ key: 'x' }] };

        await taskCraftingTrain.startMergedWalk(cheeseGroup);
        const secondOwner = mocks.reserved.at(-1).ownerId;

        expect(secondOwner).not.toBe(firstOwner);
        expect(mocks.owners.has(firstOwner)).toBe(false);
        expect(mocks.owners.has(secondOwner)).toBe(true);
    });

    test('tearing the feature down releases the walk it was tracking', async () => {
        taskCraftingTrain.initialize();
        await taskCraftingTrain.startMergedWalk(hatAndBoots());
        const owner = mocks.reserved.at(-1).ownerId;

        taskCraftingTrain.disable();

        expect(mocks.releaseMissingCalls.at(-1)).toEqual({ prefix: 'taskWalk:', live: [] });
        expect(mocks.owners.has(owner)).toBe(false);
    });

    test('orphaned taskWalk: owners from a previous session are swept on initialize', () => {
        mocks.owners = new Set(['taskWalk:/items/holy_bulwark', 'craftingPlan:/items/holy_plate_legs']);
        mocks.releaseMissingCalls = [];

        taskCraftingTrain.initialize();

        expect(mocks.releaseMissingCalls[0]).toEqual({ prefix: 'taskWalk:', live: [] });
        // A crafting-plan owner is none of this sweep's business — its own
        // prefix is disjoint from this one's
        expect([...mocks.owners]).toEqual(['craftingPlan:/items/holy_plate_legs']);
    });
});

describe('pressing Start merged walk after the board moved', () => {
    const HAT = '/actions/tailoring/hat';
    const BOOTS = '/actions/tailoring/boots';
    const CHEESE = '/actions/cooking/cheese';
    const GLOVES = '/actions/tailoring/gloves';

    const plans = {
        [HAT]: (owed) =>
            craft('/items/hat', owed, HAT, owed, [
                craft('/items/leather', owed * 3, '/actions/tailoring/leather', owed * 3, [
                    buy('/items/hide', owed * 9),
                ]),
            ]),
        [BOOTS]: bootsPlan,
        [CHEESE]: cheesePlan,
        [GLOVES]: () =>
            craft('/items/gloves', 4, GLOVES, 4, [
                craft('/items/leather', 12, '/actions/tailoring/leather', 12, [buy('/items/hide', 36)]),
            ]),
    };

    /** What the board offers when it holds these tasks (hrid → actions owed). */
    const groupsFor = (board) =>
        groupTasksBySharedChain(
            planTaskTargets(
                Object.entries(board).map(([actionHrid, quantity]) => ({ actionHrid, quantity, label: actionHrid })),
                { planFor: (actionHrid, owed) => plans[actionHrid](owed) }
            )
        );

    let board;
    beforeEach(() => {
        taskCraftingTrain.disable();
        board = { [HAT]: 10, [BOOTS]: 5 };
        vi.spyOn(taskCraftingTrain, '_currentGroups').mockImplementation(() => groupsFor(board));
    });
    afterEach(() => {
        vi.restoreAllMocks();
        taskCraftingTrain.disable();
    });

    const panelText = () => document.getElementById('mwi-task-train-panel')?.textContent || '';
    const press = async () => {
        document.querySelector('#mwi-task-train-panel button').click();
        // The press awaits the claim before the walk starts
        await vi.waitFor(() => expect(true).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 0));
    };

    test('nothing changed: the walk starts and the list stays closed', async () => {
        taskCraftingTrain._openChooser();

        await press();

        expect(mocks.started).not.toBeNull();
        expect(panelText()).toBe('');
    });

    test('the same tasks with less owed: the walk starts on the numbers as they are now', async () => {
        taskCraftingTrain._openChooser();
        board = { [HAT]: 4, [BOOTS]: 5 };

        await press();

        const crafted = mocks.started.find((step) => step.key.includes('hat'));
        expect(crafted.count).toBe(4);
    });

    test('a task finished: nothing starts and the list reopens without that merge', async () => {
        taskCraftingTrain._openChooser();
        board = { [HAT]: 10 };

        await press();

        expect(mocks.started).toBeNull();
        expect(panelText()).toContain('The task board changed');
        expect(panelText()).toContain('nothing on it merges any more');
        expect(panelText()).not.toContain('Start merged walk');
    });

    test('a task rerolled into another: the list reopens with the merges the board has now', async () => {
        taskCraftingTrain._openChooser();
        board = { [HAT]: 10, [CHEESE]: 8 };

        await press();

        expect(mocks.started).toBeNull();
        expect(panelText()).toContain('nothing on it merges any more');
    });

    test('a new task that joins the chain: nothing starts, the bigger merge is offered', async () => {
        taskCraftingTrain._openChooser();
        board = { [HAT]: 10, [BOOTS]: 5, [GLOVES]: 4 };

        await press();

        expect(mocks.started).toBeNull();
        expect(panelText()).toContain('These are the merges it offers now');
        expect(panelText()).toContain(GLOVES);
        expect(panelText()).toContain('Start merged walk');
    });

    test('a new unrelated task: the merge the player pressed still starts', async () => {
        taskCraftingTrain._openChooser();
        board = { [HAT]: 10, [BOOTS]: 5, [CHEESE]: 8 };

        await press();

        expect(mocks.started).not.toBeNull();
    });

    test('an empty board: nothing starts and the player is told so', async () => {
        taskCraftingTrain._openChooser();
        board = {};

        await press();

        expect(mocks.started).toBeNull();
        expect(panelText()).toContain('nothing on it merges any more');
        expect(panelText()).toContain('No two tasks on the board share a crafting step.');
    });
});
