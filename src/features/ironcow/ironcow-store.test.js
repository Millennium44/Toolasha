/**
 * The panel's own state, and the two rules it keeps.
 *
 * Every key is per character — an iron cow's plan is not the main's — and the
 * only thing that can be stored is a tick that is on. A tick turned off is
 * removed rather than written as `false`, so a stale `false` can never sit in
 * storage arguing with a stage the character has since finished.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

// `debounce` models storage's debounced writes: a non-immediate write waits in `queued`, where a read does
// not see it, and a newer write of the same key replaces it
const disk = vi.hoisted(() => ({
    values: {},
    readPending: null,
    debounce: false,
    queued: {},
    byChar: {},
    failUpdate: false,
}));
// Mutable so the character-switch race test can move the active character
// mid-flight, the way a real switch does.
const characterId = vi.hoisted(() => ({ current: 'charA', home: 'charA' }));

vi.mock('../../utils/character-key.js', () => ({
    // The real key carries the character id; here each character gets its own map in disk.byChar
    characterKey: (base) => `${base}@${characterId.current}`,
    readScoped: async (base, _store, fallback) => {
        if (disk.readPending) await disk.readPending;
        return base in disk.values ? disk.values[base] : fallback;
    },
    writeScoped: async (base, value, _store, immediate = false) => {
        if (disk.debounce && !immediate) disk.queued[base] = value;
        else disk.values[base] = value;
        return true;
    },
}));

// As the real one: one transaction reads, changes and writes the key; a stalled read holds it
vi.mock('../../core/storage.js', () => ({
    default: {
        update: async (key, mutate) => {
            if (disk.failUpdate) return null;
            if (disk.readPending) await disk.readPending;
            const [base, owner] = key.split('@');
            const held = owner === characterId.home ? disk.values[base] : disk.byChar[owner]?.[base];
            const value = mutate(held === undefined ? undefined : structuredClone(held), held !== undefined);
            if (owner === characterId.home) disk.values[base] = value;
            else disk.byChar[owner] = { ...disk.byChar[owner], [base]: value };
            return { written: true, value };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => characterId.current,
    },
}));

const {
    loadOverrides,
    setOverride,
    loadSnapshot,
    saveSnapshot,
    loadPlanCollapsed,
    setPlanCollapsed,
    loadKeepBatchCash,
    setKeepBatchCash,
    KEEP_BATCH_CASH_KEY,
    OVERRIDES_KEY,
    SNAPSHOT_KEY,
    PLAN_COLLAPSED_KEY,
} = await import('./ironcow-store.js');

beforeEach(() => {
    disk.values = {};
    disk.readPending = null;
    disk.debounce = false;
    disk.queued = {};
    disk.byChar = {};
    disk.failUpdate = false;
    characterId.current = 'charA';
    characterId.home = 'charA';
});

describe('the storage keys, deliberately unchanged by the display-name rename', () => {
    // The panel's display name is "Iron Bell Farming", but these two keys are
    // still the literal strings they always were — renaming them would orphan
    // an existing user's stage ticks and last costed loop.
    test('the stage ticks are still keyed by ironCowFarmOverrides', () => {
        expect(OVERRIDES_KEY).toBe('ironCowFarmOverrides');
    });

    test('the last costed loop is still keyed by ironCowFarmSnapshot', () => {
        expect(SNAPSHOT_KEY).toBe('ironCowFarmSnapshot');
    });
});

describe('the stage ticks', () => {
    test('start empty', async () => {
        await expect(loadOverrides()).resolves.toEqual({});
    });

    test('a tick round-trips', async () => {
        await setOverride('rooms', true);
        expect(disk.values[OVERRIDES_KEY]).toEqual({ rooms: true });
        await expect(loadOverrides()).resolves.toEqual({ rooms: true });
    });

    test('unticking removes the key rather than storing a false', async () => {
        await setOverride('rooms', true);
        await setOverride('rooms', false);
        expect(disk.values[OVERRIDES_KEY]).toEqual({});
    });

    test('two stages ticked in quick succession both stay ticked', async () => {
        // A debounced write is not visible to the next read for seconds, so the second tick read the map
        // without the first and replaced it
        disk.debounce = true;
        await setOverride('rooms', true);
        await expect(setOverride('jewelry', true)).resolves.toEqual({ rooms: true, jewelry: true });
        Object.assign(disk.values, disk.queued);
        await expect(loadOverrides()).resolves.toEqual({ rooms: true, jewelry: true });
    });

    test('two ticks made while the store is slow both land', async () => {
        let release;
        disk.readPending = new Promise((resolve) => {
            release = resolve;
        });
        const first = setOverride('rooms', true);
        const second = setOverride('jewelry', true);
        release();
        await Promise.all([first, second]);
        expect(disk.values[OVERRIDES_KEY]).toEqual({ rooms: true, jewelry: true });
    });

    test('a tick the store refused does not look ticked', async () => {
        disk.values[OVERRIDES_KEY] = { rooms: true };
        disk.failUpdate = true;
        await expect(setOverride('jewelry', true)).resolves.toEqual({ rooms: true });
    });

    test('anything stored that is not a tick is dropped on the way in', async () => {
        disk.values[OVERRIDES_KEY] = { rooms: true, jewelry: false, alchemy: 'yes' };
        await expect(loadOverrides()).resolves.toEqual({ rooms: true });
    });

    test('a stored shape that is not a map at all is nothing, not a crash', async () => {
        disk.values[OVERRIDES_KEY] = ['rooms'];
        await expect(loadOverrides()).resolves.toEqual({});
        disk.values[OVERRIDES_KEY] = 'rooms';
        await expect(loadOverrides()).resolves.toEqual({});
    });

    test("a character switch mid-tick does not file the departing character's tick under the arriving one's key", async () => {
        // Character B has already ticked "rooms" for themself
        characterId.current = 'charB';
        await setOverride('rooms', true);
        expect(disk.byChar.charB[OVERRIDES_KEY]).toEqual({ rooms: true });

        // Character A ticks "jewelry"; the store is slow, and the player switches to B before it lands
        characterId.current = 'charA';
        let releaseRead;
        disk.readPending = new Promise((resolve) => {
            releaseRead = resolve;
        });
        const ticking = setOverride('jewelry', true);
        characterId.current = 'charB';
        releaseRead();
        await ticking;

        expect(disk.byChar.charB[OVERRIDES_KEY]).toEqual({ rooms: true });
        expect(disk.values[OVERRIDES_KEY]).toEqual({ jewelry: true });
    });
});

describe('the last costed loop', () => {
    test('is nothing until one has been costed', async () => {
        await expect(loadSnapshot()).resolves.toBeNull();
    });

    test('round-trips', async () => {
        await saveSnapshot({ goldPerHour: 277_500, computedAt: 1 });
        expect(disk.values[SNAPSHOT_KEY]).toMatchObject({ goldPerHour: 277_500 });
        await expect(loadSnapshot()).resolves.toMatchObject({ goldPerHour: 277_500 });
    });

    test('a null result clears rather than half-writes', async () => {
        await saveSnapshot({ goldPerHour: 1 });
        await saveSnapshot(null);
        await expect(loadSnapshot()).resolves.toBeNull();
    });
});

describe('whether the plan section is shut', () => {
    test('defaults to open, so an upgrade changes nobody’s panel', async () => {
        await expect(loadPlanCollapsed()).resolves.toBe(false);
    });

    test('shut round-trips', async () => {
        await setPlanCollapsed(true);
        expect(disk.values[PLAN_COLLAPSED_KEY]).toBe(true);
        await expect(loadPlanCollapsed()).resolves.toBe(true);
    });

    test('opening it again round-trips', async () => {
        await setPlanCollapsed(true);
        await setPlanCollapsed(false);
        await expect(loadPlanCollapsed()).resolves.toBe(false);
    });

    test('anything stored that is not a boolean reads as open', async () => {
        disk.values[PLAN_COLLAPSED_KEY] = 'yes';
        await expect(loadPlanCollapsed()).resolves.toBe(false);
    });

    test('is keyed apart from the stage ticks and the snapshot', () => {
        expect(PLAN_COLLAPSED_KEY).not.toBe(OVERRIDES_KEY);
        expect(PLAN_COLLAPSED_KEY).not.toBe(SNAPSHOT_KEY);
    });
});

describe('whether cash is kept for the helper’s batch', () => {
    test('defaults to off, so the number is today’s', async () => {
        await expect(loadKeepBatchCash()).resolves.toBe(false);
    });

    test('on round-trips, and off again', async () => {
        await setKeepBatchCash(true);
        expect(disk.values[KEEP_BATCH_CASH_KEY]).toBe(true);
        await expect(loadKeepBatchCash()).resolves.toBe(true);
        await setKeepBatchCash(false);
        await expect(loadKeepBatchCash()).resolves.toBe(false);
    });

    test('anything stored that is not a boolean true reads as off', async () => {
        disk.values[KEEP_BATCH_CASH_KEY] = 'yes';
        await expect(loadKeepBatchCash()).resolves.toBe(false);
    });

    test('is keyed apart from the other stored state', () => {
        expect(KEEP_BATCH_CASH_KEY).toBe('ironCowFarmKeepBatchCash');
        expect(KEEP_BATCH_CASH_KEY).not.toBe(PLAN_COLLAPSED_KEY);
        expect(KEEP_BATCH_CASH_KEY).not.toBe(OVERRIDES_KEY);
    });
});
