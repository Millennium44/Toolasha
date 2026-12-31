/**
 * The saved ticks and hides when a read fails, a write is replaced, or the character changes in between.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
    character: 'c1',
    stored: {},
    unreadable: new Set(),
    gates: {},
    setGate: null,
    sets: [],
}));

vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => state.character } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            await state.gates[key];
            return state.unreadable.has(key) ? null : { found: key in state.stored, value: state.stored[key] ?? null };
        },
        update: async (key, mutate) => {
            const next = mutate(state.stored[key]);
            state.stored[key] = next;
            return { written: true, value: next };
        },
        set: async (key, value, _store, _immediate, options) => {
            state.sets.push(key);
            const gate = state.setGate;
            state.setGate = null;
            // A write a later one replaced never lands
            if (gate && (await gate) === 'replaced') return false;
            state.stored[key] = options?.fold ? options.fold(state.stored[key] ?? null, value) : value;
            return true;
        },
    },
}));

const { createCraftEnhancePrefs } = await import('./craft-enhance-prefs.js');

const HIDDEN = 'craftEnhance_hidden_';
const LEVELS = 'craftEnhance_levels_';
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** @returns {{promise: Promise, open: Function}} */
const gate = () => {
    let open;
    const promise = new Promise((resolve) => (open = resolve));
    return { promise, open };
};
let prefs;
let changes;

beforeEach(() => {
    Object.assign(state, { character: 'c1', stored: {}, gates: {}, setGate: null, sets: [] });
    state.unreadable.clear();
    changes = 0;
    prefs = createCraftEnhancePrefs({ onChange: () => changes++ });
});

describe('a read that failed', () => {
    test('of the ticks alone refuses ticks only, and is tried again though the hides were read', async () => {
        state.stored[`${LEVELS}c1`] = { levels: [7, 12], target: 5 };
        state.unreadable.add(`${LEVELS}c1`);
        await prefs.load();
        expect([prefs.canHide(), prefs.canTick()]).toEqual([true, false]);
        expect(prefs.toggleLevel(10, 5)).toBe(false);
        expect(state.sets).toEqual([]);
        prefs.setHidden('craft', ['/items/a'], true);
        state.unreadable.clear();
        await prefs.load();
        expect(prefs.levels(5)).toEqual([7, 12]);
        // The hide made meanwhile is not read over
        expect(prefs.hiddenItems('craft')).toEqual(['/items/a']);
        expect(prefs.toggleLevel(10, 5)).toBe(true);
        expect(state.stored[`${LEVELS}c1`]).toEqual({ levels: [7, 10, 12], target: 5 });
    });

    test('a load that lands after a tick does not undo it, and what a load brings is drawn once', async () => {
        const slow = gate();
        state.stored[`${LEVELS}c1`] = { levels: [7], target: 5 };
        state.gates[`${LEVELS}c1`] = slow.promise;
        const late = prefs.load();
        state.gates = {};
        await prefs.load();
        prefs.toggleLevel(12, 5);
        slow.open();
        await late;
        expect(prefs.levels(5)).toEqual([7, 12]);
        expect(changes).toBe(1);
    });
});

describe('the character', () => {
    test('a hidden list is nobody else’s, even before the new one is read', async () => {
        state.stored[`${HIDDEN}c1`] = { craft: ['/items/a'] };
        await prefs.load();
        expect(prefs.hiddenItems('craft')).toEqual(['/items/a']);
        state.character = 'c2';
        expect(prefs.hiddenItems('craft')).toEqual([]);
        expect(prefs.setHidden('craft', ['/items/b'], true)).toBe(false);
        expect(prefs.toggleLevel(7, 5)).toBe(false);
    });

    test('a read that lands after a switch is dropped', async () => {
        const slow = gate();
        state.stored = { [`${HIDDEN}c1`]: { craft: ['/items/a'] }, [`${LEVELS}c1`]: { levels: [12], target: 5 } };
        state.gates = { [`${HIDDEN}c1`]: slow.promise, [`${HIDDEN}c2`]: new Promise(() => {}) };
        const late = prefs.load();
        state.character = 'c2';
        void prefs.load();
        slow.open();
        await late;
        expect(prefs.canHide()).toBe(false);
        expect(prefs.hiddenItems('craft')).toEqual([]);
        expect(prefs.levels(5)).toEqual([5]);
    });

    test('a save that lands after a switch keeps the new character’s list', async () => {
        await prefs.load();
        const slow = gate();
        state.setGate = slow.promise;
        prefs.setHidden('craft', ['/items/a'], true);
        state.character = 'c2';
        state.stored[`${HIDDEN}c2`] = { craft: ['/items/b'] };
        await prefs.load();
        slow.open();
        await flush();
        expect(state.stored[`${HIDDEN}c1`].craft).toEqual(['/items/a']);
        expect(prefs.hiddenItems('craft')).toEqual(['/items/b']);
    });
});

test('a hide whose own write was replaced by the next one is saved with it', async () => {
    await prefs.load();
    const first = gate();
    state.setGate = first.promise;
    prefs.setHidden('craft', ['/items/a'], true);
    prefs.setHidden('craft', ['/items/b'], true);
    first.open('replaced');
    await flush();
    expect(state.stored[`${HIDDEN}c1`].craft.sort()).toEqual(['/items/a', '/items/b']);
});

describe('the kept filters', () => {
    const FILTERS = 'craftEnhance_filters_';

    test('are a record of their own that a tick does not touch, and a write keeps what another tab changed', async () => {
        state.stored[`${FILTERS}c1`] = { maxCost: '1m', later: 'kept' };
        await prefs.load();
        expect(prefs.filters()).toEqual({ maxCost: '1m', minCost: '', refined: true });
        state.stored[`${FILTERS}c1`] = { maxCost: '1m', minCost: '5k', later: 'kept' };
        expect(prefs.setFilters({ maxCost: '2m' })).toBe(true);
        expect(prefs.toggleLevel(7, 5)).toBe(true);
        expect(state.stored[`${FILTERS}c1`]).toEqual({ maxCost: '2m', minCost: '5k', later: 'kept' });
    });

    test('a change whose write was replaced by the next one is saved with it', async () => {
        await prefs.load();
        const first = gate();
        state.setGate = first.promise;
        prefs.setFilters({ maxCost: '2m' });
        prefs.setFilters({ minCost: '1k' });
        first.open('replaced');
        await flush();
        expect(state.stored[`${FILTERS}c1`]).toEqual({ maxCost: '2m', minCost: '1k' });
    });

    test('are refused until read, read again after a failure, and are nobody else’s', async () => {
        state.stored[`${FILTERS}c1`] = { maxCost: '1m' };
        state.unreadable.add(`${FILTERS}c1`);
        await prefs.load();
        expect([prefs.canFilter(), prefs.canTick()]).toEqual([false, true]);
        expect(prefs.setFilters({ maxCost: '9m' })).toBe(false);
        expect(state.sets).toEqual([]);
        state.unreadable.clear();
        await prefs.load();
        expect(prefs.filters().maxCost).toBe('1m');
        state.character = 'c2';
        expect(prefs.filters()).toEqual({ maxCost: '', minCost: '', refined: true });
        expect(prefs.setFilters({ maxCost: '9m' })).toBe(false);
    });
});

describe('the marked rows', () => {
    const MARKS = 'craftEnhance_marks_';
    const A5 = 'craft|/actions/a|5';
    const A7 = 'craft|/actions/a|7';

    test.each([
        {
            name: 'a press while the record is unread is refused, and a later read brings what is saved',
            saved: [A5],
            act: async () => {
                state.unreadable.add(`${MARKS}c1`);
                await prefs.load();
                expect([prefs.canTick(), prefs.canMark()]).toEqual([true, false]);
                expect(prefs.setMark(A7, true)).toBe(false);
                state.unreadable.clear();
                await prefs.load();
                expect(prefs.marks()).toEqual([A5]);
            },
            stored: [A5],
        },
        {
            name: 'a mark made by another tab is kept',
            saved: [],
            act: async () => {
                await prefs.load();
                state.stored[`${MARKS}c1`] = { marks: [A5] };
                prefs.setMark(A7, true);
                await flush();
                expect(prefs.marks()).toEqual([A5, A7]);
            },
            stored: [A5, A7],
        },
        {
            name: 'one item at two levels is two marks, and each comes off alone',
            saved: [A5],
            act: async () => {
                await prefs.load();
                prefs.setMark(A7, true);
                prefs.setMark(A5, false);
            },
            stored: [A7],
        },
        {
            name: 'clearing takes all of them off',
            saved: [A5, A7],
            act: async () => {
                await prefs.load();
                expect(prefs.clearMarks()).toBe(true);
                expect(prefs.marks()).toEqual([]);
            },
            stored: [],
        },
        {
            name: 'after a character switch nothing is shown or written',
            saved: [A5],
            act: async () => {
                await prefs.load();
                state.character = 'c2';
                expect(prefs.marks()).toEqual([]);
                expect(prefs.setMark(A7, true)).toBe(false);
            },
            stored: [A5],
        },
    ])('$name', async ({ saved, act, stored }) => {
        state.stored[`${MARKS}c1`] = { marks: saved };
        await act();
        await flush();
        expect(state.stored[`${MARKS}c1`]).toEqual({ marks: stored });
        expect(state.stored[`${MARKS}c2`]).toBeUndefined();
    });
});
