/** @vitest-environment happy-dom
 *
 * Random bags, queues and claims against a slow model of one rule: what is held, less what the other plans
 * claim, less what the queue will use, each unit taken once, never below zero, and nobody's own claim taken off
 * what it asks for. The real ledger, queue reader and bulk sell hold-back are used.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({ rows: [], queue: [], stored: new Map() }));

const RECIPES = {
    '/actions/crafting/a': { out: '/items/a', inputs: { '/items/log': 2, '/items/ore': 1 } },
    '/actions/crafting/b': { out: '/items/b', inputs: { '/items/log': 1 }, upgrade: '/items/sword' },
    '/actions/crafting/c': { out: '/items/c', inputs: { '/items/ore': 3 } },
};
const ENHANCE = '/actions/enhancing/enhance';

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            actionDetailMap: Object.fromEntries(
                Object.entries(RECIPES).map(([hrid, r]) => [hrid, { outputItems: [{ itemHrid: r.out, count: 1 }] }])
            ),
        }),
        getActionDetails: (hrid) => {
            const r = RECIPES[hrid];
            if (!r) return null;
            return {
                type: '/action_types/crafting',
                inputItems: Object.entries(r.inputs).map(([itemHrid, count]) => ({ itemHrid, count })),
                upgradeItemHrid: r.upgrade,
            };
        },
        getItemDetails: (hrid) =>
            hrid === '/items/sword' ? { enhancementCosts: [{ itemHrid: '/items/log', count: 2 }] } : {},
        getCurrentActions: () => world.queue,
        getInventory: () => world.rows,
        getCurrentCharacterId: () => 'char1',
        getMarketListings: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'inventoryReservations',
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => world.stored.get(key) ?? fallback,
        getJSON: async (_key, _store, fallback = null) => fallback,
        tryGet: async (key) =>
            world.stored.has(key)
                ? { found: true, value: structuredClone(world.stored.get(key)) }
                : { found: false, value: null },
        set: async (key, value) => {
            world.stored.set(key, structuredClone(value));
            return true;
        },
        update: async (key, mutate) => {
            const next = mutate(structuredClone(world.stored.get(key)), world.stored.has(key));
            if (next !== undefined) world.stored.set(key, structuredClone(next));
            return { written: next !== undefined, value: structuredClone(world.stored.get(key)) };
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../utils/action-context.js', () => ({ resolveLoadoutContext: () => null }));
vi.mock('../../utils/artisan-bonus.js', () => ({ artisanBonusFor: () => 0 }));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { whenReady: async () => {}, getAllSnapshots: () => [] },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null, on: () => {}, off: () => {} } }));

const ledger = await import('../../utils/inventory-reservations.js');
const { calculateQueuedMaterialsForAction } = await import('../../utils/material-calculator.js');
const { default: bulkSell, unitsKeptForPlans } = await import('./bulk-sell-assistant.js');
const { default: dataManager } = await import('../../core/data-manager.js');

const randomFrom = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Stock keys: a material, and one piece of equipment at three levels */
const STOCK = [
    ['/items/log', 0],
    ['/items/ore', 0],
    ['/items/sword', 0],
    ['/items/sword', 1],
    ['/items/sword', 3],
];
const keyOf = (item, level) => (level > 0 ? `${item}@${level}` : item);
const hashOf = (item, level) => `char1::/item_locations/inventory::${item}::${level}`;

/** Owner to the actions its claim is made for. The first four can also be known by what their id says */
const OWNERS = {
    'craftingPlan:/items/a': ['/actions/crafting/a'],
    'craftingPlan:/items/b': ['/actions/crafting/b', '/actions/crafting/c'],
    'taskWalk:/items/a+/items/c': ['/actions/crafting/a', '/actions/crafting/c'],
    missingMats: ['/actions/crafting/a'],
    'goal:1': [],
    'goal:2': [],
    sellQueue: [],
};
const idOutputs = (owner) => (owner.match(/^(?:craftingPlan|taskWalk):(.*)$/)?.[1] || '').split('+');

/** Units each queued crafting action uses of one stock key, and what alchemy and enhancing use of it */
function queueUse(key) {
    const byAction = {};
    let untied = 0;
    const add = (map, hrid, units) => (map[hrid] = (map[hrid] || 0) + units);
    for (const entry of world.queue) {
        if (!entry.hasMaxCount) continue;
        const left = entry.maxCount - entry.currentCount;
        if (left <= 0) continue;
        const recipe = RECIPES[entry.actionHrid];
        const [, , item, level] = entry.primaryItemHash?.split('::') || [];
        if (recipe) {
            for (const [input, per] of Object.entries(recipe.inputs)) {
                if (input === key) add(byAction, entry.actionHrid, per * left);
            }
            const used = recipe.upgrade && keyOf(recipe.upgrade, item === recipe.upgrade ? Number(level) : 0);
            if (used === key) add(byAction, entry.actionHrid, left);
        } else {
            if (keyOf(item, Number(level)) === key) untied += 1;
            if (key === '/items/log') untied += 2 * left;
        }
    }
    return { byAction, untied, total: untied + Object.values(byAction).reduce((a, b) => a + b, 0) };
}

/**
 * The most claimed units that are also queued units: the cheapest cut, over every way of leaving queued steps
 * whole, of the claims the rest can reach.
 */
function sameUnits(byAction, claims, works) {
    const steps = Object.keys(byAction);
    let best = Infinity;
    for (let cut = 0; cut < 2 ** steps.length; cut++) {
        const rest = steps.filter((_, i) => !(cut & (1 << i)));
        const whole = steps.reduce((sum, step, i) => sum + (cut & (1 << i) ? byAction[step] : 0), 0);
        const reached = claims.reduce(
            (sum, [owner, count]) => sum + (rest.some((step) => works(owner, [step])) ? count : 0),
            0
        );
        best = Math.min(best, whole + reached);
    }
    return steps.length ? best : 0;
}

beforeEach(() => {
    world.rows = [];
    world.queue = [];
    world.stored.clear();
    ledger._resetReservations();
});

describe('a stack a goal reserves whole', () => {
    test('is left out of the queue and the goal is named', async () => {
        const original = { ...dataManager };
        const essences = { '/items/gobo_essence': 'Gobo Essence', '/items/twilight_essence': 'Twilight Essence' };
        Object.assign(dataManager, {
            getInitClientData: () => ({
                actionDetailMap: {},
                itemDetailMap: Object.fromEntries(
                    Object.entries(essences).map(([hrid, name]) => [hrid, { name, isTradable: true }])
                ),
            }),
            isItemLocked: () => false,
            characterItems: Object.keys(essences).map((itemHrid) => ({
                itemHrid,
                enhancementLevel: 0,
                count: 300,
                itemLocationHrid: '/item_locations/inventory',
            })),
        });
        try {
            await ledger.loadReservations();
            await ledger.reserve(
                'goal:1',
                Object.keys(essences).map((itemHrid) => ({ itemHrid, count: 500 })),
                { label: 'Goal: Own Sinister Cape +10' }
            );
            bulkSell.selectedTabId = 'all';
            await bulkSell._start();

            expect(bulkSell.queue).toEqual([]);
            expect(bulkSell.heldCount).toBe(600);
            expect(bulkSell.statusDetail).toContain(
                'Kept for your goal Sinister Cape +10: Gobo Essence, Twilight Essence'
            );
            expect(bulkSell.statusDetail).not.toContain('held back');
        } finally {
            bulkSell._stop('');
            delete dataManager.isItemLocked;
            delete dataManager.characterItems;
            Object.assign(dataManager, original);
        }
    });
});

describe('random bags, queues and claims', () => {
    test('each unit is taken once, nothing goes below zero and nobody is blocked by their own claim', async () => {
        const random = randomFrom(20261224);
        const roll = (max) => Math.floor(random() * max);
        const pick = (list) => list[roll(list.length)];
        let compared = 0;
        let credited = 0;

        for (let round = 0; round < 400; round++) {
            ledger._resetReservations();
            world.stored.clear();
            world.rows = [];
            for (const [itemHrid, enhancementLevel] of STOCK) {
                // Two bag stacks of one thing, a worn copy, a listed one and an empty row
                for (const itemLocationHrid of [
                    '/item_locations/inventory',
                    '/item_locations/inventory',
                    '/item_locations/main_hand',
                    '/item_locations/market_listing',
                ]) {
                    if (roll(3)) world.rows.push({ itemHrid, enhancementLevel, itemLocationHrid, count: roll(9) });
                }
            }
            world.queue = Array.from({ length: roll(5) }, () => {
                const actionHrid = pick([...Object.keys(RECIPES), ENHANCE]);
                const level = pick([0, 1, 3]);
                return {
                    actionHrid,
                    hasMaxCount: true,
                    maxCount: 1 + roll(5),
                    currentCount: roll(3),
                    ...(actionHrid === ENHANCE || (actionHrid === '/actions/crafting/b' && roll(2))
                        ? { primaryItemHash: hashOf('/items/sword', level) }
                        : {}),
                };
            });
            const lines = {};
            for (const [owner, actions] of Object.entries(OWNERS)) {
                if (roll(2)) continue;
                lines[owner] = STOCK.filter(() => roll(2)).map(([itemHrid, enhancementLevel]) => ({
                    itemHrid,
                    enhancementLevel,
                    count: 1 + roll(10),
                }));
                await ledger.reserve(owner, lines[owner], { actions });
            }
            // A stale walk: after a reload only the claim's id says what it was for
            const reloaded = roll(3) === 0;
            if (reloaded) {
                await ledger.flushReservationWrites();
                ledger._resetReservations();
                await ledger.loadReservations();
            }
            const works = (owner, actionHrids) =>
                actionHrids.some(
                    (hrid) =>
                        (!reloaded && OWNERS[owner].includes(hrid)) ||
                        idOutputs(owner).includes(RECIPES[hrid]?.out ?? null)
                );

            const queued = calculateQueuedMaterialsForAction(null);
            for (const [itemHrid, level] of STOCK) {
                const key = keyOf(itemHrid, level);
                const use = queueUse(key);
                expect(queued.get(key) || 0).toBe(use.total);
                const claimsBy = (excluded, forAction) =>
                    Object.entries(lines)
                        .filter(([owner]) => !excluded.includes(owner))
                        .filter(([owner]) => !(forAction && works(owner, [forAction])))
                        .map(([owner, list]) => [
                            owner,
                            list.find((l) => l.itemHrid === itemHrid && l.enhancementLevel === level)?.count || 0,
                        ]);
                const sum = (claims) => claims.reduce((total, [, count]) => total + count, 0);
                const held = world.rows
                    .filter((r) => r.itemHrid === itemHrid && r.enhancementLevel === level)
                    .filter((r) => r.itemLocationHrid === '/item_locations/inventory')
                    .reduce((total, r) => total + r.count, 0);

                // Selling: every queued unit and every claim but the sell queue's own
                expect([key, unitsKeptForPlans(itemHrid, level)]).toEqual([
                    key,
                    use.total + sum(claimsBy(['sellQueue'], null)),
                ]);
                compared++;

                const asker = pick(Object.keys(OWNERS));
                const excludeOwner = pick([null, asker, [], ['goal:1', 'goal:2'], [asker]]);
                const excluded = [excludeOwner].flat().filter(Boolean);
                const forAction = pick([null, ...Object.keys(RECIPES)]);
                const options = { excludeOwner, forAction };
                const claims = claimsBy(excluded, forAction);
                const bare = Math.max(0, held - sum(claims));
                expect(ledger.effectiveInventory(itemHrid, level, options)).toBe(bare);
                const planRows = ledger
                    .effectiveInventoryRows(world.rows, options)
                    .filter((r) => r.itemHrid === itemHrid && r.enhancementLevel === level);
                const inBag = planRows.filter((r) => r.itemLocationHrid === '/item_locations/inventory');
                expect(inBag.reduce((total, r) => total + r.count, 0)).toBe(bare);

                // A shopping list, which also takes the queue off: claims and queue overlap on a plan's own steps
                const queuedBy = queued.byAction(key);
                const same = sameUnits(use.byAction, claims, works);
                if (same > 0) credited++;
                expect(ledger.reservedElsewhere(itemHrid, level, { ...options, queuedBy })).toBe(sum(claims) - same);

                // Nothing an excluded owner claims changes what it is told
                for (const owner of excluded) {
                    const before = ledger.reservedElsewhere(itemHrid, level, { ...options, queuedBy });
                    await ledger.release(owner);
                    expect(ledger.reservedElsewhere(itemHrid, level, { ...options, queuedBy })).toBe(before);
                    delete lines[owner];
                }
                compared += 4;
            }
        }
        expect(compared).toBeGreaterThan(9000);
        expect(credited).toBeGreaterThan(100);
    });
});
