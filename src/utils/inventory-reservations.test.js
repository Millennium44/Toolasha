/**
 * The reservation ledger: what one plan claims, and what that leaves the others.
 *
 * Two properties carry the whole feature and both are easy to get subtly wrong:
 * an owner must never be deducted from itself (or a plan grows a shortfall
 * every time it recomputes), and the whole thing must be inert while the
 * setting is off (or five features change behaviour on an unrelated release).
 * Everything else here is the storage discipline the record already owns.
 *
 * The storage and data-manager doubles follow `features/planner/goal-planner-store.test.js`.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const mockDataManager = vi.hoisted(() => ({
    currentCharacterId: 'market123',
    inventory: [],
    handlers: new Map(),
    getCurrentCharacterId: vi.fn(() => mockDataManager.currentCharacterId),
    getInventory: vi.fn(() => mockDataManager.inventory),
    on: vi.fn((event, handler) => mockDataManager.handlers.set(event, handler)),
    off: vi.fn((event) => mockDataManager.handlers.delete(event)),
}));

const mockConfig = vi.hoisted(() => ({
    enabled: true,
    getSetting: vi.fn((key) => (key === 'inventoryReservations' ? mockConfig.enabled : false)),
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
        set: vi.fn(async (key, value, storeName = 'settings') => {
            if (mockStorage.unavailable) return false;
            storeFor(storeName).set(key, structuredClone(value));
            return true;
        }),
        update: vi.fn(async (key, mutate, storeName = 'settings') => {
            if (mockStorage.unavailable) return null;
            const store = storeFor(storeName);
            const next = mutate(structuredClone(store.get(key)), store.has(key));
            if (next !== undefined) store.set(key, structuredClone(next));
            return { written: next !== undefined, value: structuredClone(store.get(key)) };
        }),
        delete: vi.fn(async (key, storeName = 'settings') => {
            storeFor(storeName).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (storeName = 'settings') => Array.from(storeFor(storeName).keys())),
    };
});

vi.mock('../core/data-manager.js', () => ({ default: mockDataManager }));
vi.mock('../core/config.js', () => ({ default: mockConfig }));
vi.mock('../core/storage.js', () => ({ default: mockStorage }));

const {
    RESERVATIONS_KEY,
    RESERVATION_TTL_MS,
    reserve,
    reserveMany,
    release,
    releaseMissing,
    loadReservations,
    allReservations,
    reservationDetail,
    reservedElsewhere,
    effectiveInventory,
    effectiveInventoryRows,
    heldInInventory,
    reservationNote,
    shortfallNote,
    mergeReservations,
    RELEASED_KEY,
    flushReservationWrites,
    ensureReservationsLoaded,
    _resetReservations,
    onReservationsChanged,
    restate,
} = await import('./inventory-reservations.js');

const LOGS = '/items/log';
const KEY = `${RESERVATIONS_KEY}_market123`;

/**
 * @param {Array<Object>} rows - Partial inventory rows
 * @returns {void}
 */
function setInventory(rows) {
    mockDataManager.inventory = rows.map((row) => ({
        itemLocationHrid: '/item_locations/inventory',
        enhancementLevel: 0,
        ...row,
    }));
}

beforeEach(() => {
    mockStorage.reset();
    mockConfig.enabled = true;
    mockDataManager.currentCharacterId = 'market123';
    setInventory([{ itemHrid: LOGS, count: 500 }]);
    _resetReservations();
});

describe('reserve, replace and release', () => {
    test('a reservation is one owner’s current claim, and reserving again replaces it', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }], { label: 'Goal: Cheese sword' });
        expect(reservedElsewhere(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(300);

        await reserve('goal:a', [{ itemHrid: LOGS, count: 120 }], { label: 'Goal: Cheese sword' });
        expect(reservedElsewhere(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(120);
    });

    test('two lines for one item in a single claim are one claim, summed', async () => {
        await reserve('goal:a', [
            { itemHrid: LOGS, count: 100 },
            { itemHrid: LOGS, count: 50 },
        ]);
        expect(reservedElsewhere(LOGS)).toBe(150);
    });

    test('an enhancement level is part of which item is claimed', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300, enhancementLevel: 5 }]);
        expect(reservedElsewhere(LOGS, 0)).toBe(0);
        expect(reservedElsewhere(LOGS, 5)).toBe(300);
    });

    test('release drops the claim', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await release('goal:a');
        expect(reservedElsewhere(LOGS)).toBe(0);
        expect(allReservations()['goal:a']).toBeUndefined();
    });

    test('reserving nothing is a release — a plan that needs nothing holds nothing', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await reserve('goal:a', []);
        expect(allReservations()['goal:a']).toBeUndefined();
    });

    test('non-positive and malformed lines are dropped rather than stored', async () => {
        await reserve('goal:a', [
            { itemHrid: LOGS, count: 0 },
            { itemHrid: LOGS, count: -5 },
            { count: 10 },
            null,
            { itemHrid: LOGS, count: 7 },
        ]);
        expect(allReservations()['goal:a'].lines).toEqual([{ itemHrid: LOGS, enhancementLevel: 0, count: 7 }]);
    });
});

describe('reserveMany: many claims, one write', () => {
    test('three owners, one of them twice, land in a single save', async () => {
        await reserve('goal:keep', [{ itemHrid: LOGS, count: 10 }]);
        await flushReservationWrites();
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();

        const landed = await reserveMany([
            { ownerId: 'goal:a', lines: [{ itemHrid: LOGS, count: 100 }], label: 'Goal: Same name' },
            { ownerId: 'goal:b', lines: [{ itemHrid: LOGS, count: 50 }], label: 'Goal: Same name' },
            { ownerId: 'goal:c', lines: [{ itemHrid: LOGS, enhancementLevel: 2, count: 5 }], label: 'Goal: Other' },
            // A repeated owner: the later entry replaces the earlier, as two `reserve` calls would
            { ownerId: 'goal:a', lines: [{ itemHrid: LOGS, count: 120 }], label: 'Goal: Same name' },
        ]);
        await flushReservationWrites();

        expect(landed).toBe(true);
        expect(mockStorage.update).toHaveBeenCalledTimes(1);
        const ledger = allReservations();
        expect(ledger['goal:a'].lines[0].count).toBe(120);
        expect(ledger['goal:b'].label).toBe('Goal: Same name');
        expect(ledger['goal:c'].lines).toEqual([{ itemHrid: LOGS, enhancementLevel: 2, count: 5 }]);
        // A claim not named in the call is left alone: it replaces per owner, it is not a sweep
        expect(ledger['goal:keep'].lines[0].count).toBe(10);
    });

    test('an entry with nothing usable releases that owner, in the same write', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 100 }]);
        await flushReservationWrites();
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();

        await reserveMany([
            { ownerId: 'goal:a', lines: [] },
            { ownerId: 'goal:b', lines: [{ itemHrid: LOGS, count: 1 }] },
        ]);
        await flushReservationWrites();

        expect(mockStorage.update).toHaveBeenCalledTimes(1);
        expect(allReservations()['goal:a']).toBeUndefined();
        expect(allReservations()['goal:b']).toBeDefined();
    });

    test('empty input writes nothing', async () => {
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        expect(await reserveMany([])).toBe(false);
        expect(await reserveMany([{ ownerId: 'goal:a', lines: [] }])).toBe(false);
        await flushReservationWrites();
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
    });

    test('writes nothing while the ledger is off', async () => {
        mockConfig.enabled = false;
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        expect(await reserveMany([{ ownerId: 'goal:a', lines: [{ itemHrid: LOGS, count: 1 }] }])).toBe(false);
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
    });

    test('a caller that has moved on after the load writes nothing', async () => {
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        const landed = await reserveMany([{ ownerId: 'goal:a', lines: [{ itemHrid: LOGS, count: 1 }] }], {
            abandoned: () => true,
        });
        await flushReservationWrites();
        expect(landed).toBe(false);
        expect(allReservations()['goal:a']).toBeUndefined();
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
    });
});

describe('the change event', () => {
    test('a reserve, a release and an orphan sweep each announce, and an unsubscribed listener hears nothing', async () => {
        const heard = vi.fn();
        const off = onReservationsChanged(heard);
        await reserve('goal:a', [{ itemHrid: LOGS, count: 10 }]);
        expect(heard).toHaveBeenCalledTimes(1);
        await release('goal:a');
        expect(heard).toHaveBeenCalledTimes(2);
        await reserve('goal:b', [{ itemHrid: LOGS, count: 10 }]);
        await releaseMissing('goal:', []);
        expect(heard).toHaveBeenCalledTimes(4);
        // Nothing to release is no change
        await release('goal:never');
        expect(heard).toHaveBeenCalledTimes(4);
        off();
        await reserve('goal:c', [{ itemHrid: LOGS, count: 10 }]);
        expect(heard).toHaveBeenCalledTimes(4);
    });

    test('a load that adopts stored claims announces once, and a load that finds nothing new does not', async () => {
        mockStorage.storeFor('settings').set(KEY, {
            'goal:a': { label: 'A', updatedAt: Date.now(), lines: [{ itemHrid: LOGS, enhancementLevel: 0, count: 5 }] },
        });
        _resetReservations();
        const heard = vi.fn();
        const off = onReservationsChanged(heard);
        await ensureReservationsLoaded();
        expect(heard).toHaveBeenCalledTimes(1);
        expect(reservedElsewhere(LOGS)).toBe(5);
        await loadReservations();
        expect(heard).toHaveBeenCalledTimes(1);
        off();
    });

    test('a listener that throws does not stop the others', async () => {
        const heard = vi.fn();
        const offBad = onReservationsChanged(() => {
            throw new Error('boom');
        });
        const offGood = onReservationsChanged(heard);
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        await reserve('goal:a', [{ itemHrid: LOGS, count: 10 }]);
        expect(heard).toHaveBeenCalledTimes(1);
        offBad();
        offGood();
        log.mockRestore();
    });
});

describe('what a plan may plan against', () => {
    test('an owner is never deducted from itself', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:a' })).toBe(500);
    });

    test('owners doing the same work are asked for together, and none of their claims comes off', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await reserve('goal:b', [{ itemHrid: LOGS, count: 50 }]);
        await reserve('goal:c', [{ itemHrid: LOGS, count: 100 }]);
        expect(effectiveInventory(LOGS, 0, { excludeOwner: ['goal:a', 'goal:b'] })).toBe(400);
        expect(shortfallNote(1, LOGS, 0, { excludeOwner: ['goal:a', 'goal:b', 'goal:c'] })).toBe('');
    });

    test('another owner’s claim comes off', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(200);
    });

    test('units a queued action of the plan will use are left out of its claim, for a reader that asks', async () => {
        await reserve('craftingPlan:a', [{ itemHrid: LOGS, count: 100 }], { actions: ['step', 'other'] });
        await reserve('craftingPlan:b', [{ itemHrid: LOGS, count: 100 }], { actions: ['step', 'third'] });
        await reserve('craftingPlan:c', [{ itemHrid: LOGS, count: 100 }], { actions: ['third'] });
        await reserve('goal:g', [{ itemHrid: LOGS, count: 100 }]);
        const left = (queuedBy, options = {}) => reservedElsewhere(LOGS, 0, { queuedBy, ...options });
        expect(left(null)).toBe(400);
        expect(left({})).toBe(400);
        expect(left({ unrelated: 100 })).toBe(400);
        expect(left({ step: 60 })).toBe(340);
        expect(left({ step: 150 })).toBe(250);
        expect(left({ step: 900 })).toBe(200);
        // Every unit finds the one claim it can cover, whichever step comes first
        expect(left({ step: 100, third: 100, other: 100 })).toBe(100);
        expect(left({ third: 200, step: 100 })).toBe(100);
        expect(left({ step: 100, other: 100 })).toBe(200);
        expect(left({ other: 100, step: 100 })).toBe(200);
        // A claim already left out for the asker takes none of them
        expect(left({ step: 100 }, { forAction: 'other' })).toBe(200);
        expect(left({ step: 100 }, { excludeOwner: 'craftingPlan:b' })).toBe(200);
        // Another level is another stock
        expect(reservedElsewhere(LOGS, 3, { queuedBy: { step: 100 } })).toBe(0);
    });

    test('claims beyond what is held floor at zero rather than going negative', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 400 }]);
        await reserve('goal:b', [{ itemHrid: LOGS, count: 400 }]);
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:c' })).toBe(0);
    });

    test('a caller that counts held its own way passes it in', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        // 500 in the bag plus 200 bought-but-unclaimed, as the action calculator counts it
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b', held: 700 })).toBe(400);
    });

    test('held counts only unequipped copies at the level asked for', () => {
        setInventory([
            { itemHrid: LOGS, count: 500 },
            { itemHrid: LOGS, count: 9, itemLocationHrid: '/item_locations/equipment' },
            { itemHrid: LOGS, count: 4, enhancementLevel: 3 },
        ]);
        expect(heldInInventory(LOGS)).toBe(500);
        expect(heldInInventory(LOGS, 3)).toBe(4);
    });
});

describe('inventory rows with other claims taken out', () => {
    test('a claim is spent once across the rows that carry the item', async () => {
        setInventory([
            { itemHrid: LOGS, count: 200 },
            { itemHrid: LOGS, count: 300 },
            { itemHrid: '/items/coin', count: 50 },
        ]);
        await reserve('goal:a', [{ itemHrid: LOGS, count: 250 }]);

        const rows = effectiveInventoryRows(mockDataManager.inventory, { excludeOwner: 'goal:b' });
        expect(rows.map((row) => [row.itemHrid, row.count])).toEqual([
            [LOGS, 250],
            ['/items/coin', 50],
        ]);
    });

    test('a claim is taken from bag rows only, even when a worn row is listed first', async () => {
        setInventory([
            { itemHrid: LOGS, count: 1, itemLocationHrid: '/item_locations/equipment' },
            { itemHrid: LOGS, count: 300, itemLocationHrid: '/item_locations/inventory' },
        ]);
        await reserve('goal:a', [{ itemHrid: LOGS, count: 100 }]);

        const rows = effectiveInventoryRows(mockDataManager.inventory, { excludeOwner: 'goal:b' });
        expect(rows.map((row) => [row.itemLocationHrid, row.count])).toEqual([
            ['/item_locations/equipment', 1],
            ['/item_locations/inventory', 200],
        ]);
    });

    test('the caller cannot write through the result into the real inventory', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 100 }]);
        const rows = effectiveInventoryRows(mockDataManager.inventory, { excludeOwner: 'goal:b' });
        rows[0].count = 1;
        expect(mockDataManager.inventory[0].count).toBe(500);
    });
});

describe('the visibility line', () => {
    test('names the claimant when a shortfall is somebody else’s claim', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }], { label: 'Goal: Cheese sword' });
        expect(shortfallNote(120, LOGS, 0, { excludeOwner: 'goal:b' })).toBe(
            '120 short — 300 reserved by "Goal: Cheese sword"'
        );
    });

    test('names two claimants, and counts the rest', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }], { label: 'Goal: Cheese sword' });
        await reserve('goal:b', [{ itemHrid: LOGS, count: 100 }], { label: 'Goal: Holy sword' });
        expect(shortfallNote(1, LOGS, 0, { excludeOwner: 'goal:z' })).toBe(
            '1 short — 400 reserved by "Goal: Cheese sword" and "Goal: Holy sword"'
        );

        await reserve('goal:c', [{ itemHrid: LOGS, count: 50 }], { label: 'Goal: Third' });
        await reserve('goal:d', [{ itemHrid: LOGS, count: 25 }], { label: 'Goal: Fourth' });
        expect(shortfallNote(1, LOGS, 0, { excludeOwner: 'goal:z' })).toBe(
            '1 short — 475 reserved by "Goal: Cheese sword" and 3 other plans'
        );
    });

    test('is empty when nothing else has a claim, so a caller can append it blind', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        expect(shortfallNote(120, LOGS, 0, { excludeOwner: 'goal:a' })).toBe('');
    });

    test('names the claim on its own for a caller with no shortfall to quote', async () => {
        // The crafting-plan panel's list is the plan for ONE unit of output while
        // its Buy button re-plans for the whole run: it can say truthfully who
        // holds the stock, and cannot say by how much the run is short.
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }], { label: 'Goal: Cheese sword' });
        await reserve('goal:b', [{ itemHrid: LOGS, count: 100 }], { label: 'Goal: Holy sword' });
        expect(reservationNote(LOGS, 0, { excludeOwner: 'goal:z' })).toBe(
            '400 reserved by "Goal: Cheese sword" and "Goal: Holy sword"'
        );
    });

    test('the claim line and the shortfall line name the same claimants', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }], { label: 'Goal: Cheese sword' });
        expect(shortfallNote(120, LOGS, 0, { excludeOwner: 'goal:b' })).toBe(
            `120 short — ${reservationNote(LOGS, 0, { excludeOwner: 'goal:b' })}`
        );
    });

    test('the claim line is empty when nothing else has a claim', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        expect(reservationNote(LOGS, 0, { excludeOwner: 'goal:a' })).toBe('');
    });

    test('detail is ordered largest claim first', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 10 }], { label: 'Small' });
        await reserve('goal:b', [{ itemHrid: LOGS, count: 90 }], { label: 'Large' });
        expect(reservationDetail(LOGS).byOwner.map((entry) => entry.label)).toEqual(['Large', 'Small']);
    });
});

describe('the setting is off by default and off means inert', () => {
    beforeEach(() => {
        mockConfig.enabled = false;
    });

    test('effectiveInventory is the held count, untouched', async () => {
        mockConfig.enabled = true;
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        mockConfig.enabled = false;

        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(500);
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b', held: 700 })).toBe(700);
        expect(reservedElsewhere(LOGS)).toBe(0);
        expect(shortfallNote(120, LOGS)).toBe('');
    });

    test('rows come back as the very same array', () => {
        const rows = mockDataManager.inventory;
        expect(effectiveInventoryRows(rows, { excludeOwner: 'goal:b' })).toBe(rows);
    });

    test('reserve writes nothing at all', async () => {
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        expect(await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }])).toBe(false);
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
        expect(allReservations()).toEqual({});
    });

    test('a release with nothing to drop still writes nothing', async () => {
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        expect(await release('goal:a')).toBe(false);
        expect(await releaseMissing('goal:', [])).toBe(0);
        await flushReservationWrites();
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
    });

    test('an owner that releases while off is gone, not waiting to come back on', async () => {
        mockConfig.enabled = true;
        await reserve('missingMats', [{ itemHrid: LOGS, count: 300 }]);
        await flushReservationWrites();

        mockConfig.enabled = false;
        expect(await release('missingMats')).toBe(true);
        await flushReservationWrites();
        // The claim is gone and the removal is written down: a release while
        // off still has to outlive a peer that has not seen it
        expect(Object.keys(mockStorage.storeFor('settings').get(KEY))).toEqual([RELEASED_KEY]);
        expect(mockStorage.storeFor('settings').get(KEY)[RELEASED_KEY]).toHaveProperty('missingMats');

        // Switched back on, with the record read from storage rather than memory
        _resetReservations();
        mockConfig.enabled = true;
        expect(await loadReservations()).toEqual({});
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(500);
    });

    test('an orphan sweep while off drops the deleted goal’s claim', async () => {
        mockConfig.enabled = true;
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await reserve('goal:b', [{ itemHrid: LOGS, count: 100 }]);
        await flushReservationWrites();

        mockConfig.enabled = false;
        expect(await releaseMissing('goal:', ['goal:b'])).toBe(1);
        await flushReservationWrites();
        expect(Object.keys(mockStorage.storeFor('settings').get(KEY)).sort()).toEqual([RELEASED_KEY, 'goal:b']);
        expect(mockStorage.storeFor('settings').get(KEY)[RELEASED_KEY]).toHaveProperty('goal:a');
    });

    /*
     * The load a release needs must not leak into the read paths: those staying
     * inert is the whole safety property of the off switch, and the release now
     * puts a real ledger in memory for them to be tempted by.
     */
    test('the read paths stay inert even once a release has loaded the ledger', async () => {
        mockConfig.enabled = true;
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await reserve('missingMats', [{ itemHrid: LOGS, count: 150 }]);
        await flushReservationWrites();

        mockConfig.enabled = false;
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(500);

        await release('missingMats');
        await flushReservationWrites();

        // `goal:a` is still on the record, and still claims nothing anyone can see
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(500);
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b', held: 700 })).toBe(700);
        expect(reservedElsewhere(LOGS)).toBe(0);
        expect(reservationDetail(LOGS)).toEqual({ total: 0, byOwner: [] });
        expect(shortfallNote(120, LOGS)).toBe('');
        expect(effectiveInventoryRows(mockDataManager.inventory)).toBe(mockDataManager.inventory);
        expect(allReservations()).toEqual({});
    });
});

describe('persistence', () => {
    test('a claim round-trips under the character’s own key', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }], { label: 'Goal: Cheese sword' });
        await flushReservationWrites();
        expect(mockStorage.storeFor('settings').has(KEY)).toBe(true);

        _resetReservations();
        const ledger = await loadReservations();
        expect(ledger['goal:a'].lines).toEqual([{ itemHrid: LOGS, enhancementLevel: 0, count: 300 }]);
        expect(ledger['goal:a'].label).toBe('Goal: Cheese sword');
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(200);
    });

    test('another character’s ledger is not this one’s', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await flushReservationWrites();

        mockDataManager.currentCharacterId = 'ironcow456';
        expect(await loadReservations()).toEqual({});
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(500);
    });

    test('a store that cannot be read leaves the ledger in hand rather than blanking it', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await flushReservationWrites();

        mockStorage.unavailable = true;
        expect(reservedElsewhere(LOGS)).toBe(300);
        await loadReservations();
        expect(reservedElsewhere(LOGS)).toBe(300);
    });
});

describe('owners that no longer exist', () => {
    test('a deleted goal’s claim goes with it', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await reserve('goal:b', [{ itemHrid: LOGS, count: 100 }]);
        await reserve('missingMats', [{ itemHrid: LOGS, count: 50 }]);

        expect(await releaseMissing('goal:', ['goal:b'])).toBe(1);
        expect(Object.keys(allReservations()).sort()).toEqual(['goal:b', 'missingMats']);
    });

    test('a claim nobody has restamped inside the TTL expires on load', async () => {
        const now = Date.UTC(2026, 0, 15);
        vi.setSystemTime(now);
        await reserve('craftingPlan:/items/cheese', [{ itemHrid: LOGS, count: 300 }]);
        await flushReservationWrites();

        _resetReservations();
        vi.setSystemTime(now + RESERVATION_TTL_MS + 1);
        expect(await loadReservations()).toEqual({});
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(500);
        vi.useRealTimers();
    });

    test('a stored claim with no stamp cannot be restamped, so it expires at once', async () => {
        mockStorage.storeFor('settings').set(KEY, {
            'craftingPlan:/items/cheese': { label: 'old', lines: [{ itemHrid: LOGS, count: 300 }] },
        });
        expect(await loadReservations()).toEqual({});
    });
});

describe('two devices’ ledgers as one', () => {
    test('per owner, the claim made later wins', () => {
        const local = { 'goal:a': { label: 'A', updatedAt: 200, lines: [{ itemHrid: LOGS, count: 300 }] } };
        const incoming = { 'goal:a': { label: 'A', updatedAt: 100, lines: [{ itemHrid: LOGS, count: 50 }] } };
        expect(mergeReservations(local, incoming)['goal:a'].lines[0].count).toBe(300);
        expect(mergeReservations(incoming, local)['goal:a'].lines[0].count).toBe(300);
    });

    test('claims are never summed — one plan recomputed on two devices is one claim', () => {
        const local = { 'goal:a': { updatedAt: 1, lines: [{ itemHrid: LOGS, count: 300 }] } };
        const incoming = { 'goal:a': { updatedAt: 2, lines: [{ itemHrid: LOGS, count: 300 }] } };
        expect(mergeReservations(local, incoming)['goal:a'].lines[0].count).toBe(300);
    });

    test('an owner only one device has is kept', () => {
        const merged = mergeReservations(
            { 'goal:a': { updatedAt: 1, lines: [] } },
            { 'goal:b': { updatedAt: 1, lines: [] } }
        );
        expect(Object.keys(merged).sort()).toEqual(['goal:a', 'goal:b']);
    });

    test('a stamped copy beats an unstamped one either way round', () => {
        const stamped = { 'goal:a': { updatedAt: 5, lines: [{ itemHrid: LOGS, count: 1 }] } };
        const unstamped = { 'goal:a': { lines: [{ itemHrid: LOGS, count: 99 }] } };
        expect(mergeReservations(stamped, unstamped)['goal:a'].lines[0].count).toBe(1);
        expect(mergeReservations(unstamped, stamped)['goal:a'].lines[0].count).toBe(1);
    });

    test('a non-object on either side is ignored rather than thrown over', () => {
        expect(mergeReservations(null, undefined)).toEqual({});
        expect(mergeReservations({ 'goal:a': null }, { 'goal:b': 7 })).toEqual({});
    });
});

describe('a character switch moves the whole ledger', () => {
    const IRONCOW = `${RESERVATIONS_KEY}_ironcow456`;

    /**
     * @param {string} owner - Owner id
     * @param {number} count - Units of logs claimed
     * @returns {Object} A stored reservation, stamped now so the TTL keeps it
     */
    function storedClaim(owner, count) {
        return { [owner]: { label: owner, updatedAt: Date.now(), lines: [{ itemHrid: LOGS, count }] } };
    }

    test('the arriving character’s claims are read back on the switch, not on the next write', async () => {
        mockStorage.storeFor('settings').set(IRONCOW, storedClaim('goal:theirs', 300));
        await ensureReservationsLoaded();

        mockDataManager.currentCharacterId = 'ironcow456';
        await mockDataManager.handlers.get('character_switched')();
        await flushReservationWrites();

        // A render path cannot await a load; it must already be there
        expect(reservedElsewhere(LOGS, 0, { excludeOwner: 'goal:mine' })).toBe(300);
        expect(effectiveInventory(LOGS, 0, { excludeOwner: 'goal:mine' })).toBe(200);
    });

    test('a load in flight when the character switches is not taken for the arriving character’s', async () => {
        mockStorage.storeFor('settings').set(KEY, storedClaim('goal:departing', 300));
        mockStorage.storeFor('settings').set(IRONCOW, storedClaim('goal:theirs', 100));

        // Hold the departing character's read open so the switch lands mid-load
        let openTheGate;
        const gate = new Promise((resolve) => {
            openTheGate = resolve;
        });
        const readStore = mockStorage.tryGet.getMockImplementation();
        mockStorage.tryGet.mockImplementationOnce(async (...args) => {
            await gate;
            return readStore(...args);
        });

        const inFlight = ensureReservationsLoaded();
        mockDataManager.currentCharacterId = 'ironcow456';
        const claimed = reserve('goal:new', [{ itemHrid: LOGS, count: 10 }]);
        openTheGate();
        await Promise.all([inFlight, claimed]);
        await flushReservationWrites();

        // The arriving character's own claim is still there: the departing
        // character's dead load must not have passed for an empty ledger
        expect(Object.keys(mockStorage.storeFor('settings').get(IRONCOW)).sort()).toEqual(['goal:new', 'goal:theirs']);
        expect(mockStorage.storeFor('settings').get(KEY)['goal:departing']).toBeTruthy();
    });
});

describe('pending operations keep their character identity', () => {
    const IRONCOW = `${RESERVATIONS_KEY}_ironcow456`;
    const OWNER = 'goal:shared';
    const operations = [
        ['reserve', () => reserve(OWNER, [{ itemHrid: LOGS, count: 10 }]), false],
        ['empty reserve', () => reserve(OWNER, []), false],
        ['reserveMany', () => reserveMany([{ ownerId: OWNER, lines: [{ itemHrid: LOGS, count: 10 }] }]), false],
        ['empty reserveMany entry', () => reserveMany([{ ownerId: OWNER, lines: [] }]), false],
        ['release', () => release(OWNER), false],
        ['releaseMissing', () => releaseMissing('goal:', []), 0],
    ];

    /** @returns {Object} A storage gate with an explicit completion signal. */
    function holdNextRead() {
        const { promise, resolve } = Promise.withResolvers();
        const read = mockStorage.tryGet.getMockImplementation();
        mockStorage.tryGet.mockImplementationOnce(async (...args) => {
            await promise;
            return read(...args);
        });
        return resolve;
    }

    /** @param {number} count - Stock claimed. @returns {Object} A current stored ledger. */
    function ledger(count) {
        return {
            [OWNER]: {
                label: 'Shared owner',
                updatedAt: Date.now(),
                lines: [{ itemHrid: LOGS, enhancementLevel: 2, count }],
            },
        };
    }

    test.each(operations)(
        '%s cannot edit an arriving character after its pending load',
        async (_name, run, skipped) => {
            const departing = ledger(5);
            const arriving = ledger(50);
            mockStorage.storeFor('settings').set(KEY, departing);
            mockStorage.storeFor('settings').set(IRONCOW, arriving);
            const finish = holdNextRead();
            const pending = run();
            mockDataManager.currentCharacterId = 'ironcow456';
            await ensureReservationsLoaded();
            mockStorage.set.mockClear();
            mockStorage.update.mockClear();
            finish();
            const result = await pending;
            await flushReservationWrites();

            expect(mockStorage.storeFor('settings').get(IRONCOW)).toEqual(arriving);
            expect(mockStorage.storeFor('settings').get(KEY)).toEqual(departing);
            expect(allReservations()).toEqual(arriving);
            expect(result).toBe(skipped);
            expect(mockStorage.set).not.toHaveBeenCalled();
            expect(mockStorage.update).not.toHaveBeenCalled();
        }
    );

    test.each(operations)('%s notices a switch before another ledger caller does', async (_name, run, skipped) => {
        const departing = ledger(5);
        const arriving = ledger(50);
        mockStorage.storeFor('settings').set(KEY, departing);
        mockStorage.storeFor('settings').set(IRONCOW, arriving);
        const finish = holdNextRead();
        const pending = run();
        mockDataManager.currentCharacterId = 'ironcow456';
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        finish();
        const result = await pending;
        await flushReservationWrites();

        expect(mockStorage.storeFor('settings').get(IRONCOW)).toEqual(arriving);
        expect(mockStorage.storeFor('settings').get(KEY)).toEqual(departing);
        expect(result).toBe(skipped);
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
        await ensureReservationsLoaded();
        expect(allReservations()).toEqual(arriving);
    });

    test.each(operations)('%s stays canceled after switching away and back', async (_name, run, skipped) => {
        mockStorage.storeFor('settings').set(KEY, ledger(5));
        mockStorage.storeFor('settings').set(IRONCOW, ledger(50));
        const finish = holdNextRead();
        const pending = run();
        mockDataManager.currentCharacterId = 'ironcow456';
        await ensureReservationsLoaded();
        const newer = ledger(75);
        mockStorage.storeFor('settings').set(KEY, newer);
        mockDataManager.currentCharacterId = 'market123';
        await ensureReservationsLoaded();
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        finish();
        const result = await pending;
        await flushReservationWrites();

        expect(mockStorage.storeFor('settings').get(KEY)).toEqual(newer);
        expect(allReservations()).toEqual(newer);
        expect(result).toBe(skipped);
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
    });

    test.each(operations)('%s cannot move a queued save to the arriving character', async (name, run) => {
        const departing = ledger(5);
        mockStorage.storeFor('settings').set(KEY, departing);
        const arriving = ledger(50);
        mockStorage.storeFor('settings').set(IRONCOW, arriving);
        await ensureReservationsLoaded();
        const started = Promise.withResolvers();
        const finish = Promise.withResolvers();
        const write = mockStorage.update.getMockImplementation();
        mockStorage.update.mockImplementationOnce(async (...args) => {
            const written = await write(...args);
            started.resolve();
            await finish.promise;
            return written;
        });
        const first = reserve('first', [{ itemHrid: LOGS, count: 1 }]);
        await started.promise;
        const edited = Promise.withResolvers();
        const off = onReservationsChanged(edited.resolve);
        const pending = run();
        await edited.promise;
        off();
        // The second operation already edited A and queued its save, but the
        // deferred character_switched handler has not reset the record yet.
        mockDataManager.currentCharacterId = 'ironcow456';
        finish.resolve();
        const [firstWritten, result] = await Promise.all([first, pending]);
        await flushReservationWrites();

        expect(mockStorage.storeFor('settings').get(IRONCOW)).toEqual(arriving);
        expect(firstWritten).toBe(true);
        // A folded save goes to the key it was asked for, so the departing character's own edit still lands
        expect(result).toBe(name === 'releaseMissing' ? 1 : true);
        const kept = mockStorage.storeFor('settings').get(KEY);
        expect(kept.first.lines[0].count).toBe(1);
        // The claiming operations restate the shared claim at 10; the others release it
        expect(kept[OWNER]?.lines[0].count).toBe(name === 'reserve' || name === 'reserveMany' ? 10 : undefined);
    });

    test.each([operations[0], operations[2]])('%s rechecks the setting after loading', async (_name, run) => {
        const stored = ledger(5);
        mockStorage.storeFor('settings').set(KEY, stored);
        const finish = holdNextRead();
        const pending = run();
        mockConfig.enabled = false;
        mockStorage.set.mockClear();
        mockStorage.update.mockClear();
        finish();
        const result = await pending;
        await flushReservationWrites();

        expect(mockStorage.storeFor('settings').get(KEY)).toEqual(stored);
        expect(result).toBe(false);
        expect(mockStorage.set).not.toHaveBeenCalled();
        expect(mockStorage.update).not.toHaveBeenCalled();
    });

    test('a load overtaken during expiry cleanup returns no stale claims or change event', async () => {
        mockStorage.storeFor('settings').set(KEY, {
            ...ledger(5),
            expired: { updatedAt: Date.now() - RESERVATION_TTL_MS - 1, lines: [{ itemHrid: LOGS, count: 1 }] },
        });
        mockStorage.storeFor('settings').set(IRONCOW, ledger(50));
        const started = Promise.withResolvers();
        const finish = Promise.withResolvers();
        const write = mockStorage.update.getMockImplementation();
        mockStorage.update.mockImplementationOnce(async (...args) => {
            const written = await write(...args);
            started.resolve();
            await finish.promise;
            return written;
        });
        const pending = loadReservations();
        await started.promise;
        mockDataManager.currentCharacterId = 'ironcow456';
        await ensureReservationsLoaded();
        const heard = vi.fn();
        const off = onReservationsChanged(heard);
        finish.resolve();
        const loaded = await pending;
        await flushReservationWrites();
        off();

        expect(loaded).toEqual({});
        expect(heard).not.toHaveBeenCalled();
        expect(allReservations()[OWNER].lines[0].count).toBe(50);
    });

    test('an obsolete load does not return another character’s claims', async () => {
        const arriving = ledger(50);
        mockStorage.storeFor('settings').set(KEY, ledger(5));
        mockStorage.storeFor('settings').set(IRONCOW, arriving);
        const finish = holdNextRead();
        const pending = loadReservations();
        mockDataManager.currentCharacterId = 'ironcow456';
        await ensureReservationsLoaded();
        finish();
        expect(await pending).toEqual({});
        expect(allReservations()).toEqual(arriving);
    });

    test('finishing an obsolete load leaves the arriving character’s shared load in place', async () => {
        mockStorage.storeFor('settings').set(KEY, ledger(5));
        mockStorage.storeFor('settings').set(IRONCOW, ledger(50));
        mockStorage.tryGet.mockClear();
        const finishDeparting = holdNextRead();
        const departing = ensureReservationsLoaded();
        mockDataManager.currentCharacterId = 'ironcow456';
        const finishArriving = holdNextRead();
        const arriving = ensureReservationsLoaded();
        finishDeparting();
        await departing;
        const shared = ensureReservationsLoaded();
        const readCount = mockStorage.tryGet.mock.calls.length;
        finishArriving();
        await Promise.all([arriving, shared]);

        expect(readCount).toBe(2);
        expect(allReservations()[OWNER].lines[0].count).toBe(50);
    });
});

describe('a ledger that could not be read is not a ledger that is empty', () => {
    test('a claim made while the read fails does not overwrite what is stored', async () => {
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }], { label: 'Goal: A' });
        await flushReservationWrites();
        _resetReservations();

        // The read fails and the write would not — a transient failure rather
        // than a dead store, which is the case a blind overwrite destroys
        mockStorage.tryGet.mockImplementationOnce(async () => null);
        expect(await reserve('goal:b', [{ itemHrid: LOGS, count: 10 }])).toBe(false);
        await flushReservationWrites();

        expect(Object.keys(mockStorage.storeFor('settings').get(KEY))).toEqual(['goal:a']);
    });

    test('a non-finite count is not a claim on every copy in the bag', async () => {
        await reserve('goal:a', [
            { itemHrid: LOGS, count: Infinity },
            { itemHrid: LOGS, count: 25 },
        ]);
        expect(allReservations()['goal:a'].lines).toEqual([{ itemHrid: LOGS, enhancementLevel: 0, count: 25 }]);
    });
});

/*
 * A released claim used to come back. The ledger is synced, `release()` left no
 * trace of the removal, and the fold has no way to tell an owner this device
 * DELETED from one it has simply never seen — so a peer that had not released
 * yet pushed the claim straight back in, and every other plan's shortfall was
 * then computed against stock reserved for a plan that does not exist.
 */
describe('a release outlives a peer that has not seen it', () => {
    /** @returns {number} A stamp far enough from zero for the TTL to be meaningful */
    const T0 = Date.UTC(2026, 5, 1);

    /**
     * @param {string} owner - Owner id
     * @param {number} updatedAt - Claim stamp
     * @param {number} [count] - Units of logs claimed
     * @returns {Object} A one-owner ledger, as a peer would hold it
     */
    function peerLedger(owner, updatedAt, count = 300) {
        return { [owner]: { label: owner, updatedAt, lines: [{ itemHrid: LOGS, count }] } };
    }

    test('a peer still holding a released claim does not bring it back', async () => {
        vi.setSystemTime(T0);
        await reserve('craftingPlan:/items/cheese', [{ itemHrid: LOGS, count: 300 }]);
        // What a peer that synced before the release is still carrying
        const peer = structuredClone(allReservations());

        vi.setSystemTime(T0 + 1000);
        await release('craftingPlan:/items/cheese');
        await flushReservationWrites();

        const folded = mergeReservations(mockStorage.storeFor('settings').get(KEY), peer);
        expect(folded['craftingPlan:/items/cheese']).toBeUndefined();
        vi.useRealTimers();
    });

    test('releaseMissing gets the same protection as release', async () => {
        vi.setSystemTime(T0);
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await reserve('goal:b', [{ itemHrid: LOGS, count: 100 }]);
        const peer = structuredClone(allReservations());

        vi.setSystemTime(T0 + 1000);
        expect(await releaseMissing('goal:', ['goal:b'])).toBe(1);
        await flushReservationWrites();

        const folded = mergeReservations(mockStorage.storeFor('settings').get(KEY), peer);
        expect(folded['goal:a']).toBeUndefined();
        expect(folded['goal:b']).toBeTruthy();
        vi.useRealTimers();
    });

    test('a claim a peer made for the first time still arrives', () => {
        const local = { [RELEASED_KEY]: { 'goal:a': T0 } };
        const folded = mergeReservations(local, peerLedger('goal:b', T0 - 5000));
        expect(folded['goal:b'].lines[0].count).toBe(300);
    });

    test('a claim re-made after the release is a new claim and survives', () => {
        const local = { [RELEASED_KEY]: { 'goal:a': T0 } };
        const folded = mergeReservations(local, peerLedger('goal:a', T0 + 1));
        expect(folded['goal:a'].lines[0].count).toBe(300);
        // …and one stamped at the release itself is the copy being released
        expect(mergeReservations(local, peerLedger('goal:a', T0))['goal:a']).toBeUndefined();
    });

    test('the fold reads the same whichever side the tombstone is on', () => {
        const tombstoned = { [RELEASED_KEY]: { 'goal:a': T0 } };
        const stale = peerLedger('goal:a', T0 - 1000);
        expect(mergeReservations(tombstoned, stale)['goal:a']).toBeUndefined();
        expect(mergeReservations(stale, tombstoned)['goal:a']).toBeUndefined();
        // The tombstone itself survives both ways round, or the next fold revives
        expect(mergeReservations(tombstoned, stale)[RELEASED_KEY]).toEqual({ 'goal:a': T0 });
        expect(mergeReservations(stale, tombstoned)[RELEASED_KEY]).toEqual({ 'goal:a': T0 });
    });

    test('two devices that both released one owner keep the later release', () => {
        const a = { [RELEASED_KEY]: { 'goal:a': T0 } };
        const b = { [RELEASED_KEY]: { 'goal:a': T0 + 5000 } };
        expect(mergeReservations(a, b)[RELEASED_KEY]['goal:a']).toBe(T0 + 5000);
        expect(mergeReservations(b, a)[RELEASED_KEY]['goal:a']).toBe(T0 + 5000);
    });

    test('a tombstone past the TTL is pruned and one inside it survives', async () => {
        vi.setSystemTime(T0);
        await reserve('goal:old', [{ itemHrid: LOGS, count: 300 }]);
        await release('goal:old');
        await flushReservationWrites();
        expect(mockStorage.storeFor('settings').get(KEY)[RELEASED_KEY]).toEqual({ 'goal:old': T0 });

        // Inside the TTL: still suppressing
        _resetReservations();
        vi.setSystemTime(T0 + RESERVATION_TTL_MS - 1000);
        await loadReservations();
        expect(mockStorage.storeFor('settings').get(KEY)[RELEASED_KEY]).toEqual({ 'goal:old': T0 });

        // Past it: no claim it could suppress can still be alive, so it goes
        _resetReservations();
        vi.setSystemTime(T0 + RESERVATION_TTL_MS + 1);
        await loadReservations();
        await flushReservationWrites();
        expect(mockStorage.storeFor('settings').get(KEY)).toEqual({});
        vi.useRealTimers();
    });

    test('reserving the owner again drops its tombstone', async () => {
        vi.setSystemTime(T0);
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await release('goal:a');
        vi.setSystemTime(T0 + 1000);
        await reserve('goal:a', [{ itemHrid: LOGS, count: 120 }]);
        await flushReservationWrites();

        const stored = mockStorage.storeFor('settings').get(KEY);
        expect(stored[RELEASED_KEY]).toBeUndefined();
        expect(reservedElsewhere(LOGS, 0, { excludeOwner: 'goal:b' })).toBe(120);
        vi.useRealTimers();
    });

    test('the tombstones are not an owner anyone can see or claim under', async () => {
        vi.setSystemTime(T0);
        await reserve('goal:a', [{ itemHrid: LOGS, count: 300 }]);
        await release('goal:a');
        await flushReservationWrites();

        expect(allReservations()).toEqual({});
        expect(await loadReservations()).toEqual({});
        expect(reservationDetail(LOGS)).toEqual({ total: 0, byOwner: [] });
        expect(await reserve(RELEASED_KEY, [{ itemHrid: LOGS, count: 10 }])).toBe(false);
        vi.useRealTimers();
    });
});

describe('restating a claim beside another tab', () => {
    test('keeps what the other tab claimed, and what it released stays released', async () => {
        await reserve('craftingPlan:/items/bow', [{ itemHrid: LOGS, count: 10 }]);
        await reserve('goal:gone', [{ itemHrid: LOGS, count: 5 }]);
        // Another tab, on the same storage: one claim made, one released
        const stored = structuredClone(mockStorage.storeFor('settings').get(KEY));
        delete stored['goal:gone'];
        stored[RELEASED_KEY] = { 'goal:gone': Date.now() + 1 };
        stored['goal:theirs'] = { label: 'Theirs', updatedAt: Date.now(), lines: [{ itemHrid: LOGS, count: 70 }] };
        mockStorage.storeFor('settings').set(KEY, stored);

        expect(restate('craftingPlan:/items/bow', [{ itemHrid: LOGS, count: 4 }])).toBe(true);
        await flushReservationWrites();
        await new Promise((resolve) => setTimeout(resolve, 0));

        const after = mockStorage.storeFor('settings').get(KEY);
        expect(after['goal:theirs']?.lines).toEqual([{ itemHrid: LOGS, count: 70 }]);
        expect(after['craftingPlan:/items/bow'].lines[0].count).toBe(4);
        expect(after['goal:gone']).toBeUndefined();
    });
});

describe('restating beside another tab, and putting back only what is missing', () => {
    test('a claim restated to nothing is released without dropping the other tab’s', async () => {
        await reserve('craftingPlan:/items/bow', [{ itemHrid: LOGS, count: 10 }]);
        const stored = structuredClone(mockStorage.storeFor('settings').get(KEY));
        stored['goal:theirs'] = { label: 'Theirs', updatedAt: Date.now(), lines: [{ itemHrid: LOGS, count: 70 }] };
        mockStorage.storeFor('settings').set(KEY, stored);

        expect(restate('craftingPlan:/items/bow', [])).toBe(true);
        await flushReservationWrites();
        await new Promise((resolve) => setTimeout(resolve, 0));

        const after = mockStorage.storeFor('settings').get(KEY);
        expect(after['goal:theirs']?.lines).toEqual([{ itemHrid: LOGS, count: 70 }]);
        expect(after['craftingPlan:/items/bow']).toBeUndefined();
        expect(after[RELEASED_KEY]['craftingPlan:/items/bow']).toBeGreaterThan(0);
    });

    test('missingOnly claims for an owner holding nothing, and neither restates nor releases the others', async () => {
        await reserve('goal:held', [{ itemHrid: LOGS, count: 10 }]);
        await reserve('goal:empty', [{ itemHrid: LOGS, count: 20 }]);
        const held = structuredClone(allReservations()['goal:held']);

        await reserveMany(
            [
                { ownerId: 'goal:held', lines: [{ itemHrid: LOGS, count: 999 }] },
                { ownerId: 'goal:empty', lines: [] },
                { ownerId: 'goal:new', lines: [{ itemHrid: LOGS, count: 30 }] },
            ],
            { missingOnly: true }
        );

        expect(allReservations()['goal:held']).toEqual(held);
        expect(allReservations()['goal:empty'].lines[0].count).toBe(20);
        expect(allReservations()['goal:new'].lines[0].count).toBe(30);
    });
});

describe('two tabs of one character writing the ledger', () => {
    const line = (count) => [{ itemHrid: LOGS, count }];
    const stored = () => mockStorage.storeFor('settings').get(KEY);
    /** What another tab does to storage after this one has read it */
    function otherTab(edit) {
        const next = structuredClone(stored() || {});
        edit(next);
        mockStorage.storeFor('settings').set(KEY, next);
    }
    const theirs = (next) => {
        next['goal:theirs'] = { label: 'Theirs', updatedAt: Date.now(), lines: line(70) };
    };
    const released = (owner) => (next) => {
        delete next[owner];
        next[RELEASED_KEY] = { ...next[RELEASED_KEY], [owner]: Date.now() };
    };

    test.each([
        ['reserve', () => reserve('goal:mine', line(5))],
        ['reserveMany', () => reserveMany([{ ownerId: 'goal:mine', lines: line(5) }])],
        ['release', () => release('goal:old')],
        ['releaseMissing', () => releaseMissing('goal:old', [])],
    ])('%s keeps what the other tab claimed and released', async (_name, write) => {
        await reserve('goal:old', line(1));
        await reserve('goal:gone', line(2));
        otherTab(theirs);
        otherTab(released('goal:gone'));

        await write();

        expect(stored()['goal:theirs'].lines[0].count).toBe(70);
        expect(stored()['goal:gone']).toBeUndefined();
    });

    test('claiming an owner again in the moment it was released keeps the claim', async () => {
        vi.useFakeTimers();
        try {
            await reserve('goal:a', line(1));
            await release('goal:a');
            await reserve('goal:a', line(3));
            expect(stored()['goal:a'].lines[0].count).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });

    test.each([
        ['this tab', () => release('goal:a')],
        ['another tab or device', async () => otherTab(released('goal:a'))],
    ])('a claim released by %s does not come back with missingOnly, reload included', async (_who, letGo) => {
        const putBack = () => reserveMany([{ ownerId: 'goal:a', lines: line(9) }], { missingOnly: true });
        await reserve('goal:a', line(9));
        await letGo();
        await putBack();
        expect(stored()['goal:a']).toBeUndefined();

        _resetReservations();
        await loadReservations();
        await putBack();
        expect(allReservations()['goal:a']).toBeUndefined();
        expect(stored()['goal:a']).toBeUndefined();
        expect(stored()[RELEASED_KEY]['goal:a']).toBeGreaterThan(0);
    });

    describe('putting back a claim another tab changes between the read and the write', () => {
        /** Run `edit` as another tab right before this tab's next write transaction */
        const beforeNextWrite = (edit) => {
            const real = mockStorage.update.getMockImplementation();
            mockStorage.update.mockImplementationOnce((...args) => {
                otherTab(edit);
                return real(...args);
            });
        };
        const priced = (next) => {
            next['goal:a'] = { label: 'Fresh', updatedAt: Date.now() - 5, lines: line(100) };
        };

        test.each([false, true])('keeps the claim it made (evenReleased %s)', async (evenReleased) => {
            await loadReservations();
            beforeNextWrite(priced);
            await reserveMany([{ ownerId: 'goal:a', lines: line(9) }], { missingOnly: true, evenReleased });
            expect(stored()['goal:a'].lines[0].count).toBe(100);
            expect(allReservations()['goal:a'].lines[0].count).toBe(100);

            // Nor does this tab's next write bring the older figure back
            await reserve('goal:b', line(1));
            expect(stored()['goal:a'].lines[0].count).toBe(100);
        });

        test.each([false, true])('keeps the release it made (evenReleased %s)', async (evenReleased) => {
            await loadReservations();
            beforeNextWrite(released('goal:a'));
            await reserveMany([{ ownerId: 'goal:a', lines: line(9) }], { missingOnly: true, evenReleased });
            await reserve('goal:b', line(1));
            expect(stored()['goal:a']).toBeUndefined();
            expect(allReservations()['goal:a']).toBeUndefined();
        });

        test('a write asked for meanwhile gives way too', async () => {
            await loadReservations();
            await reserve('goal:walk', line(1));
            beforeNextWrite(priced);
            const putting = reserveMany([{ ownerId: 'goal:a', lines: line(9) }], { missingOnly: true });
            while (!allReservations()['goal:a']) await Promise.resolve();
            restate('goal:walk', line(2));
            await putting;
            await flushReservationWrites();
            expect(stored()['goal:a'].lines[0].count).toBe(100);
            expect(stored()['goal:walk'].lines[0].count).toBe(2);
            expect(allReservations()['goal:a'].lines[0].count).toBe(100);
        });

        test('a claim made here while it is being put back is an ordinary edit', async () => {
            await loadReservations();
            beforeNextWrite(priced);
            const putting = reserveMany([{ ownerId: 'goal:a', lines: line(9) }], { missingOnly: true });
            while (!allReservations()['goal:a']) await Promise.resolve();
            restate('goal:a', line(40));
            await putting;
            await flushReservationWrites();
            expect(stored()['goal:a'].lines[0].count).toBe(40);
            expect(allReservations()['goal:a'].lines[0].count).toBe(40);
        });
    });
});

describe('the load sweep beside another tab', () => {
    const claimAt = (count, updatedAt) => ({ label: 'x', updatedAt, lines: [{ itemHrid: LOGS, count }] });
    const stale = () => Date.now() - RESERVATION_TTL_MS - 1000;

    /** Run `edit` on storage between this tab's read of the ledger and its sweep's write */
    function betweenReadAndWrite(edit) {
        const read = mockStorage.tryGet.getMockImplementation();
        mockStorage.tryGet.mockImplementationOnce(async (...args) => {
            const answer = await read(...args);
            const next = structuredClone(mockStorage.storeFor('settings').get(KEY));
            edit(next);
            mockStorage.storeFor('settings').set(KEY, next);
            return answer;
        });
    }

    test.each([
        ['reserved', 'goal:theirs'],
        ['renewed a claim this tab thinks expired', 'goal:old'],
    ])('keeps what another tab %s in between', async (_what, owner) => {
        mockStorage.storeFor('settings').set(KEY, {
            'goal:old': claimAt(1, stale()),
            'goal:dead': claimAt(2, stale()),
        });
        betweenReadAndWrite((next) => {
            next[owner] = claimAt(70, Date.now());
        });

        await loadReservations();

        const stored = mockStorage.storeFor('settings').get(KEY);
        expect(stored[owner]?.lines[0].count).toBe(70);
        expect(stored['goal:dead']).toBeUndefined();
        expect(allReservations()[owner]?.lines[0].count).toBe(70);
        expect(allReservations()['goal:dead']).toBeUndefined();
    });
});

describe('a claim stamped ahead of this clock', () => {
    const ahead = () => Date.now() + 120_000;
    const line = (count) => [{ itemHrid: LOGS, count }];
    const stored = () => mockStorage.storeFor('settings').get(KEY);
    /** Another device's claim, arrived in storage after this tab read the ledger */
    async function fromAFastClock(owner) {
        await reserve(owner, line(1));
        const updatedAt = ahead();
        const next = structuredClone(stored());
        next[owner] = { label: 'fast', updatedAt, lines: line(99) };
        mockStorage.storeFor('settings').set(KEY, next);
        return updatedAt;
    }

    test.each([
        ['reserve', (owner) => reserve(owner, line(3))],
        ['reserveMany', (owner) => reserveMany([{ ownerId: owner, lines: line(3) }])],
        ['restate', async (owner) => restate(owner, line(3))],
    ])('%s still replaces it, stamped just after it', async (_name, write) => {
        const fast = await fromAFastClock('goal:a');
        await write('goal:a');
        await flushReservationWrites();

        expect(stored()['goal:a'].lines[0].count).toBe(3);
        expect(stored()['goal:a'].updatedAt).toBe(fast + 1);
        expect(allReservations()['goal:a'].lines[0].count).toBe(3);
    });

    test.each([
        ['release', (owner) => release(owner)],
        ['releaseMissing', () => releaseMissing('goal:', [])],
        ['restate to nothing', async (owner) => restate(owner, [])],
        ['an empty reserveMany entry', (owner) => reserveMany([{ ownerId: owner, lines: [] }])],
    ])('%s still lets it go', async (_name, write) => {
        await fromAFastClock('goal:a');
        await write('goal:a');
        await flushReservationWrites();

        expect(stored()['goal:a']).toBeUndefined();
        expect(allReservations()['goal:a']).toBeUndefined();
    });

    test('claim, release, claim, release inside one millisecond ends released', async () => {
        vi.useFakeTimers();
        try {
            for (const count of [1, 2]) {
                await reserve('goal:a', line(count));
                expect(stored()['goal:a'].lines[0].count).toBe(count);
                await release('goal:a');
                expect(stored()['goal:a']).toBeUndefined();
            }
        } finally {
            vi.useRealTimers();
        }
    });

    test.each([2, 3, 4])('writes on %i devices syncing do not push its stamp past the writes made', async (devices) => {
        vi.useFakeTimers();
        try {
            const start = Date.now();
            const skew = 120_000;
            // Device 0 runs two minutes fast; each has its own stored ledger and syncs through one gist
            const clock = (i) => (i === 0 ? skew : i * 7);
            const copies = Array.from({ length: devices }, () => ({}));
            let gist = {};
            let writes = 0;
            const onDevice = async (i, elapsed, write) => {
                vi.setSystemTime(start + elapsed + clock(i));
                mockStorage.storeFor('settings').set(KEY, mergeReservations(copies[i], gist));
                _resetReservations();
                await loadReservations();
                await write();
                await flushReservationWrites();
                writes += 1;
                copies[i] = structuredClone(stored() || {});
                gist = mergeReservations(gist, copies[i]);
            };
            const stamps = () => [gist['goal:a']?.updatedAt, gist[RELEASED_KEY]?.['goal:a']].filter(Boolean);

            for (let round = 0; round < 3; round++) {
                for (let i = 0; i < devices; i++) {
                    await onDevice(i, round, () => reserve('goal:a', line(i + 1)));
                    await onDevice(i, round, async () => restate('goal:a', line(i + 2)));
                    await onDevice((i + 1) % devices, round, () => release('goal:a'));
                    for (const stamp of stamps()) expect(stamp).toBeLessThanOrEqual(start + round + skew + writes);
                }
            }
            // Once every clock has passed the fast one's past, a stamp is the writer's own clock again
            const later = 10 * skew;
            await onDevice(1, later, () => reserve('goal:a', line(4)));
            expect(gist['goal:a'].updatedAt).toBe(start + later + clock(1));
        } finally {
            vi.useRealTimers();
        }
    });

    test.each([
        ['this tab', () => release('goal:a')],
        [
            'another tab',
            async () => {
                const next = structuredClone(stored());
                delete next['goal:a'];
                next[RELEASED_KEY] = { 'goal:a': Date.now() };
                mockStorage.storeFor('settings').set(KEY, next);
            },
        ],
    ])('evenReleased claims again after a release by %s, missingOnly alone does not', async (_who, letGo) => {
        vi.useFakeTimers();
        try {
            const entries = [{ ownerId: 'goal:a', lines: line(9) }];
            await reserve('goal:a', line(9));
            await letGo();
            await reserveMany(entries, { missingOnly: true });
            expect(stored()['goal:a']).toBeUndefined();

            await reserveMany(entries, { missingOnly: true, evenReleased: true });
            await flushReservationWrites();
            expect(stored()['goal:a'].lines[0].count).toBe(9);
            expect(allReservations()['goal:a'].lines[0].count).toBe(9);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a claim that passes its seven days while the page runs is cut from storage, not folded back', async () => {
        vi.useFakeTimers();
        try {
            await reserve('goal:old', line(5));
            vi.setSystemTime(Date.now() + RESERVATION_TTL_MS + 1000);
            await reserve('goal:new', line(1));
            expect(stored()['goal:old']).toBeUndefined();
            expect(allReservations()['goal:old']).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('the claims of locked Equipment Watch cards', () => {
    const SPEAR = '/actions/cheesesmithing/spear';
    const LOG = '/items/log';
    const CARD = 'equipmentWatch:/items/spear::7';
    const OTHER = 'equipmentWatch:/items/spear::8';

    test('a card counts another card on its recipe against itself, and the craft panel counts neither', async () => {
        await reserveMany([
            { ownerId: CARD, lines: [{ itemHrid: LOG, count: 20 }], actions: [SPEAR] },
            { ownerId: OTHER, lines: [{ itemHrid: LOG, count: 30 }], actions: [SPEAR] },
        ]);
        expect(reservedElsewhere(LOG, 0, { excludeOwner: ['missingMats', CARD], forAction: SPEAR })).toBe(30);
        expect(reservedElsewhere(LOG, 0, { excludeOwner: 'missingMats', forAction: SPEAR })).toBe(0);
        expect(reservedElsewhere(LOG, 0, { forAction: '/actions/cheesesmithing/shield' })).toBe(50);
    });

    test('what a standing claim works on can be given again without a write', async () => {
        await reserveMany([{ ownerId: CARD, lines: [{ itemHrid: LOG, count: 20 }] }]);
        mockStorage.update.mockClear();
        mockStorage.set.mockClear();
        const before = structuredClone(allReservations()[CARD]);
        await reserveMany([{ ownerId: CARD, actions: [SPEAR], actionsOnly: true }]);
        expect(allReservations()[CARD]).toEqual(before);
        expect(reservedElsewhere(LOG, 0, { forAction: SPEAR })).toBe(0);
        expect(mockStorage.update).not.toHaveBeenCalled();
        expect(mockStorage.set).not.toHaveBeenCalled();
    });
});
