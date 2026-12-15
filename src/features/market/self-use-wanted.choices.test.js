/** @vitest-environment happy-dom */
/**
 * The saved Retransmute / Ignore choices beside the keep list: a record of their own
 * (`selfUseChoices_<characterId>`) that never touches the marks.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 'main',
    stored: {},
    onUpdateRead: null,
    onAfterMutate: null,
    failWrites: false,
    failReads: false,
    writeListeners: new Set(),
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key, _store, fallback) => (key in state.stored ? state.stored[key] : fallback),
        tryGet: async (key) => {
            if (state.failReads) return null;
            return key in state.stored ? { found: true, value: state.stored[key] } : { found: false, value: null };
        },
        parseJSON: (raw) => raw,
        update: async (key, mutate) => {
            const current = state.stored[key];
            state.onUpdateRead?.();
            const next = mutate(current, key in state.stored);
            if (key.startsWith('selfUseChoices_')) state.onAfterMutate?.();
            if (state.failWrites) return null;
            if (next === undefined) return { written: false, value: current };
            state.stored[key] = next;
            return { written: true, value: next };
        },
        // One transaction over several keys, the way core/storage.js runs it
        updateMany: async (_store, keys, mutate) => {
            const values = {};
            for (const key of keys) values[key] = state.stored[key];
            state.onUpdateRead?.();
            const entries = mutate({ ...values });
            if (keys.some((key) => key.startsWith('selfUseChoices_'))) state.onAfterMutate?.();
            if (state.failWrites) return null;
            if (entries === undefined) return { values, written: [] };
            Object.assign(state.stored, entries);
            return { values: { ...values, ...entries }, written: Object.keys(entries) };
        },
        onWrite: (listener) => {
            state.writeListeners.add(listener);
            return () => state.writeListeners.delete(listener);
        },
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSettingValue: (_id, fallback) => fallback } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => state.charId, getInitClientData: () => ({ itemDetailMap: {} }) },
}));

const { default: selfUseWanted } = await import('./self-use-wanted.js');
const { mergeChoiceRecords, readChoices } = await import('./self-use-choices.js');
const { ownsKey } = await import('../sync/sync-ownership.js');

const FRENZY = '/items/frenzy';
const PROVOKE = '/items/provoke';
const NOW = Date.UTC(2026, 11, 14);

beforeEach(() => {
    state.charId = 'main';
    state.stored = {};
    state.onUpdateRead = null;
    state.onAfterMutate = null;
    state.failWrites = false;
    state.failReads = false;
    state.writeListeners = new Set();
    selfUseWanted._reset();
    vi.setSystemTime(NOW);
});

describe('saving a choice', () => {
    test('Retransmute and Ignore are stored in their own record and the marks are untouched', async () => {
        state.stored.selfUseWanted_main = { v: 2, items: [FRENZY] };
        await selfUseWanted.loadChoices();
        expect(await selfUseWanted.setChoice(FRENZY, 'retransmute')).toBe(true);
        expect(await selfUseWanted.setChoice(PROVOKE, 'ignore')).toBe(true);
        expect(state.stored.selfUseChoices_main).toEqual({
            v: 1,
            items: {
                [FRENZY]: { mode: 'retransmute', basis: 'marked', at: NOW },
                [PROVOKE]: { mode: 'ignore', basis: 'unmarked', at: NOW },
            },
        });
        expect(state.stored.selfUseWanted_main).toEqual({ v: 2, items: [FRENZY] });
        expect(selfUseWanted.getChoice(FRENZY)).toBe('retransmute');
        expect(selfUseWanted.getChoice(PROVOKE)).toBe('ignore');
    });

    test('Keep after Retransmute clears the entry (a stamped clear), and the mark logic is as before', async () => {
        await selfUseWanted.setChoice(FRENZY, 'retransmute');
        expect(await selfUseWanted.setKept(FRENZY, false)).toBe(false);
        expect(await selfUseWanted.setChoice(FRENZY, null)).toBe(true);
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
        expect(state.stored.selfUseChoices_main.items[FRENZY]).toEqual({ mode: null, at: NOW + 1 });
        // A repeat clear is stamped again, later than the last
        vi.setSystemTime(NOW + 5);
        expect(await selfUseWanted.setChoice(FRENZY, null)).toBe(true);
        expect(state.stored.selfUseChoices_main.items[FRENZY]).toEqual({ mode: null, at: NOW + 5 });
    });

    test('a Keep or Sell press stamps a clear for an item with no local entry, so a synced older choice loses', async () => {
        expect(await selfUseWanted.setChoice(PROVOKE, null)).toBe(true);
        expect(state.stored.selfUseChoices_main.items[PROVOKE]).toEqual({ mode: null, at: NOW });
        // Another device's older Ignore arrives through the sync fold
        const older = { v: 1, items: { [PROVOKE]: { mode: 'ignore', basis: 'unmarked', at: NOW - 60_000 } } };
        const folded = mergeChoiceRecords(state.stored.selfUseChoices_main, older);
        expect(folded.items[PROVOKE]).toEqual({ mode: null, at: NOW });
        // And the clear is owner-checked like any write
        expect(await selfUseWanted.setChoice(PROVOKE, null, 'someone-else')).toBe(false);
    });

    test('a profile with no choices record (an old one) reads as no choices', async () => {
        state.stored.selfUseWanted_main = { v: 2, items: [FRENZY] };
        expect(await selfUseWanted.loadChoices()).toEqual({});
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
        expect(state.stored.selfUseChoices_main).toBeUndefined();
    });

    test('a failed write leaves the screen as stored', async () => {
        await selfUseWanted.setChoice(FRENZY, 'ignore');
        state.failWrites = true;
        expect(await selfUseWanted.setChoice(FRENZY, 'retransmute')).toBe(false);
        expect(selfUseWanted.getChoice(FRENZY)).toBe('ignore');
        expect(state.stored.selfUseChoices_main.items[FRENZY].mode).toBe('ignore');
    });

    test('a character switch landing inside the write saves nothing and files nothing under the newcomer', async () => {
        state.stored.selfUseChoices_alt = {
            v: 1,
            items: { [PROVOKE]: { mode: 'ignore', basis: 'unmarked', at: NOW } },
        };
        state.onUpdateRead = () => {
            state.charId = 'alt';
        };
        expect(await selfUseWanted.setChoice(FRENZY, 'retransmute')).toBe(false);
        expect(state.stored.selfUseChoices_alt.items).toEqual({
            [PROVOKE]: { mode: 'ignore', basis: 'unmarked', at: NOW },
        });
        expect(state.stored.selfUseChoices_main).toBeUndefined();
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
    });

    test("each character's choices are separate", async () => {
        await selfUseWanted.setChoice(FRENZY, 'ignore');
        state.charId = 'alt';
        expect(await selfUseWanted.loadChoices()).toEqual({});
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
        state.charId = 'main';
        expect((await selfUseWanted.loadChoices())[FRENZY].mode).toBe('ignore');
    });

    test('a record stamped by a newer build is read as empty and never overwritten', async () => {
        state.stored.selfUseChoices_main = {
            v: 2,
            items: { [FRENZY]: { mode: 'ignore', basis: 'unmarked', at: NOW } },
            extra: true,
        };
        expect(await selfUseWanted.loadChoices()).toEqual({});
        expect(await selfUseWanted.setChoice(FRENZY, 'retransmute')).toBe(false);
        expect(state.stored.selfUseChoices_main.v).toBe(2);
    });

    test('an unknown mode is refused, and junk entries in a stored record are dropped on read', async () => {
        expect(await selfUseWanted.setChoice(FRENZY, 'keep')).toBe(false);
        expect(
            readChoices({
                v: 1,
                items: {
                    [FRENZY]: { mode: 'ignore', basis: 'marked', at: 5 },
                    '/items/nobasis': { mode: 'ignore', at: 5 },
                    '/items/a': { mode: 'sell', at: 5 },
                    '/items/b': { mode: 'ignore' },
                    nonsense: { mode: 'ignore', at: 5 },
                    '/items/c': null,
                },
            })
        ).toEqual({ [FRENZY]: { mode: 'ignore', basis: 'marked', at: 5 } });
    });

    test("another tab's write reaches the cache and the listeners", async () => {
        await selfUseWanted.loadChoices();
        const heard = vi.fn();
        selfUseWanted.onChange(heard);
        state.stored.selfUseChoices_main = {
            v: 1,
            items: { [FRENZY]: { mode: 'retransmute', basis: 'unmarked', at: NOW } },
        };
        for (const listener of state.writeListeners) {
            listener({ storeName: 'settings', keys: ['selfUseChoices_main'], origin: 'remote' });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(selfUseWanted.getChoice(FRENZY)).toBe('retransmute');
        expect(heard).toHaveBeenCalled();
    });
});

describe('a failed read', () => {
    test('is not cached as no choices: the next read retries and finds the stored record', async () => {
        state.stored.selfUseChoices_main = {
            v: 1,
            items: { [FRENZY]: { mode: 'ignore', basis: 'unmarked', at: NOW } },
        };
        state.failReads = true;
        expect(await selfUseWanted.loadChoices()).toEqual({});
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
        state.failReads = false;
        expect((await selfUseWanted.loadChoices())[FRENZY].mode).toBe('ignore');
        expect(selfUseWanted.getChoice(FRENZY)).toBe('ignore');
    });

    test('a failed re-read after another tab wrote leaves the cached choices as they were', async () => {
        await selfUseWanted.setChoice(FRENZY, 'ignore');
        state.failReads = true;
        for (const listener of state.writeListeners) {
            listener({ storeName: 'settings', keys: ['selfUseChoices_main'], origin: 'remote' });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(selfUseWanted.getChoice(FRENZY)).toBe('ignore');
    });
});

describe('the basis a choice is saved on', () => {
    test('is the stored mark, not a cache another tab or a pull has outrun', async () => {
        // This tab loaded the marks while the item was unmarked
        await selfUseWanted.load();
        // Another tab marks it; its write announcement has not been heard here yet
        state.stored.selfUseWanted_main = { v: 2, items: [FRENZY] };
        expect(await selfUseWanted.setChoice(FRENZY, 'retransmute')).toBe(true);
        expect(state.stored.selfUseChoices_main.items[FRENZY].basis).toBe('marked');
        // Once the mark reaches this tab, the newer press still applies
        await selfUseWanted.load();
        for (const listener of state.writeListeners) {
            listener({ storeName: 'settings', keys: ['selfUseWanted_main'], origin: 'remote' });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(selfUseWanted.isMarked(FRENZY)).toBe(true);
        expect(selfUseWanted.getChoice(FRENZY)).toBe('retransmute');
    });

    test('a transaction that fails saves nothing rather than guess the basis', async () => {
        state.stored.selfUseWanted_main = { v: 2, items: [FRENZY] };
        state.failWrites = true;
        expect(await selfUseWanted.setChoice(FRENZY, 'ignore')).toBe(false);
        expect(state.stored.selfUseChoices_main).toBeUndefined();
    });

    test("another tab's choice made before a mark change is retired by it; one made after survives", async () => {
        // Before: another tab saved Ignore against the unmarked item, then this tab marks it
        state.stored.selfUseChoices_main = {
            v: 1,
            items: { [FRENZY]: { mode: 'ignore', basis: 'unmarked', at: NOW } },
        };
        vi.setSystemTime(NOW + 10);
        expect(await selfUseWanted.setKept(FRENZY, true)).toBe(true);
        expect(state.stored.selfUseChoices_main.items[FRENZY]).toEqual({ mode: null, at: NOW + 10 });
        // After: another tab saves Retransmute against the new mark, stamped past the clock here, then this tab
        // writes the same mark again (no flip) and a flip of another item
        state.stored.selfUseChoices_main.items[FRENZY] = { mode: 'retransmute', basis: 'marked', at: NOW + 500 };
        expect(await selfUseWanted.setKept(FRENZY, true)).toBe(true);
        expect(await selfUseWanted.setKept(PROVOKE, true)).toBe(true);
        expect(state.stored.selfUseChoices_main.items[FRENZY].mode).toBe('retransmute');
    });

    test('a choice already made against the new mark survives the flip that lands after it', async () => {
        // The other tab's Retransmute against "marked" was committed first; the transaction that marks the item
        // reads it, so it is left alone
        state.stored.selfUseChoices_main = {
            v: 1,
            items: { [FRENZY]: { mode: 'retransmute', basis: 'marked', at: NOW + 500 } },
        };
        expect(await selfUseWanted.setKept(FRENZY, true)).toBe(true);
        expect(state.stored.selfUseChoices_main.items[FRENZY]).toEqual({
            mode: 'retransmute',
            basis: 'marked',
            at: NOW + 500,
        });
        await selfUseWanted.load();
        expect(selfUseWanted.getChoice(FRENZY)).toBe('retransmute');
    });

    test('the mark and the retirement commit together: a failed transaction changes neither', async () => {
        await selfUseWanted.setChoice(FRENZY, 'ignore');
        state.failWrites = true;
        expect(await selfUseWanted.setKept(FRENZY, true)).toBeNull();
        expect(state.stored.selfUseWanted_main).toBeUndefined();
        expect(state.stored.selfUseChoices_main.items[FRENZY].mode).toBe('ignore');
    });
});

describe('which character a write is for', () => {
    test('a write meant for another character than the current one is refused and stamps nobody', async () => {
        state.charId = 'alt';
        expect(await selfUseWanted.setChoice(FRENZY, null, 'main')).toBe(false);
        expect(await selfUseWanted.setChoice(FRENZY, 'ignore', 'main')).toBe(false);
        expect(state.stored.selfUseChoices_main).toBeUndefined();
        expect(state.stored.selfUseChoices_alt).toBeUndefined();
    });

    test('a write that landed for the owner is saved even when the character changed right after', async () => {
        state.onAfterMutate = () => {
            state.charId = 'alt';
        };
        expect(await selfUseWanted.setChoice(FRENZY, 'ignore', 'main')).toBe(true);
        expect(state.stored.selfUseChoices_main.items[FRENZY].mode).toBe('ignore');
        expect(state.stored.selfUseChoices_alt).toBeUndefined();
        // Nothing of it is shown under the newcomer
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
    });
});

describe('a switch during Clear all', () => {
    test("never clears the newcomer's choices, and the marks' clear reports it", async () => {
        state.stored.selfUseWanted_main = { v: 2, items: [FRENZY] };
        const alt = { v: 1, items: { [PROVOKE]: { mode: 'ignore', basis: 'unmarked', at: NOW } } };
        state.stored.selfUseChoices_alt = structuredClone(alt);
        // The switch lands while the marks' clear is being written
        state.onAfterMutate = () => {
            state.charId = 'alt';
        };
        // As the keep list's Clear all runs it: the choices are cleared only when the marks were
        const cleared = await selfUseWanted.clear('main');
        state.onAfterMutate = null;
        if (cleared) await selfUseWanted.clearChoices();
        expect(cleared).toBe(false);
        expect(state.stored.selfUseChoices_alt).toEqual(alt);
        // An owner that is no longer current is refused outright
        expect(await selfUseWanted.clearChoices('main')).toBe(false);
        expect(await selfUseWanted.clear('main')).toBe(false);
        expect(await selfUseWanted.setKept(FRENZY, true, 'main')).toBeNull();
        expect(state.stored.selfUseChoices_alt).toEqual(alt);
        expect(state.stored.selfUseWanted_alt).toBeUndefined();
    });
});

describe('stamps', () => {
    test('a press beats what this device last saw, even when its clock is behind', async () => {
        state.stored.selfUseChoices_main = {
            v: 1,
            items: { [FRENZY]: { mode: 'ignore', basis: 'unmarked', at: NOW + 60_000 } },
        };
        await selfUseWanted.setChoice(FRENZY, 'retransmute');
        expect(state.stored.selfUseChoices_main.items[FRENZY].at).toBe(NOW + 60_001);
        await selfUseWanted.setChoice(FRENZY, null);
        expect(state.stored.selfUseChoices_main.items[FRENZY]).toEqual({ mode: null, at: NOW + 60_002 });
    });
});

describe('a newer mark retires an older choice', () => {
    test('the entry applies while the mark is as it was, and any later mark change retires it', async () => {
        await selfUseWanted.setChoice(FRENZY, 'retransmute');
        expect(selfUseWanted.getChoice(FRENZY)).toBe('retransmute');
        // The tooltip K chip marks it
        await selfUseWanted.setKept(FRENZY, true);
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
        // The flip stamps the entry cleared (never deleted), so no later state of the mark brings it back
        expect(state.stored.selfUseChoices_main.items[FRENZY].mode).toBeNull();
        await selfUseWanted.setChoice(FRENZY, 'ignore');
        expect(state.stored.selfUseChoices_main.items[FRENZY].basis).toBe('marked');
        expect(selfUseWanted.getChoice(FRENZY)).toBe('ignore');
        await selfUseWanted.clear();
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
    });

    test('flipping the mark back (K twice) never brings an older choice back', async () => {
        await selfUseWanted.setChoice(FRENZY, 'retransmute');
        await selfUseWanted.setChoice(PROVOKE, 'ignore');
        vi.setSystemTime(NOW + 10);
        expect(await selfUseWanted.toggle(FRENZY)).toBe(true);
        expect(await selfUseWanted.toggle(FRENZY)).toBe(false);
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
        expect((await selfUseWanted.loadChoices())[FRENZY]).toEqual({ mode: null, at: NOW + 11 });
        // An item whose mark did not change keeps its choice
        expect(selfUseWanted.getChoice(PROVOKE)).toBe('ignore');
        // The settings list's Remove and Clear all flip marks too
        await selfUseWanted.setKept(PROVOKE, true);
        await selfUseWanted.clear();
        expect(selfUseWanted.getChoice(PROVOKE)).toBeNull();
        // The stamps beat an older choice another device has not synced here yet
        const older = { v: 1, items: { [FRENZY]: { mode: 'ignore', basis: 'unmarked', at: NOW + 5 } } };
        expect(mergeChoiceRecords(state.stored.selfUseChoices_main, older).items[FRENZY].mode).toBeNull();
    });

    test('clearChoices stamps every live entry as cleared', async () => {
        await selfUseWanted.setChoice(FRENZY, 'retransmute');
        await selfUseWanted.setChoice(PROVOKE, 'ignore');
        expect(await selfUseWanted.clearChoices()).toBe(true);
        expect(selfUseWanted.getChoice(FRENZY)).toBeNull();
        expect(selfUseWanted.getChoice(PROVOKE)).toBeNull();
        expect(state.stored.selfUseChoices_main.items[FRENZY].mode).toBeNull();
    });

    test('Clear all stamps each live entry later than its copy elsewhere, so a fold without the floor keeps it', async () => {
        await selfUseWanted.setChoice(FRENZY, 'retransmute');
        const elsewhere = structuredClone(state.stored.selfUseChoices_main);
        expect(await selfUseWanted.clearChoices()).toBe(true);
        // A build that does not know the floor drops it on its next write
        const { clearedAt: _dropped, ...withoutFloor } = state.stored.selfUseChoices_main;
        expect(readChoices(mergeChoiceRecords(withoutFloor, elsewhere))[FRENZY].mode).toBeNull();
        expect(readChoices(mergeChoiceRecords(elsewhere, withoutFloor))[FRENZY].mode).toBeNull();
    });

    test('Clear all beats an older choice another device has not synced here yet', async () => {
        // Nothing saved on this device at all
        vi.setSystemTime(NOW + 100);
        expect(await selfUseWanted.clearChoices()).toBe(true);
        // Another device's Ignore, made before the Clear all, arrives either way round
        const older = { v: 1, items: { [PROVOKE]: { mode: 'ignore', basis: 'unmarked', at: NOW } } };
        const pulled = mergeChoiceRecords(state.stored.selfUseChoices_main, older);
        const pushed = mergeChoiceRecords(older, state.stored.selfUseChoices_main);
        expect(readChoices(pulled)[PROVOKE]?.mode ?? null).toBeNull();
        expect(readChoices(pushed)[PROVOKE]?.mode ?? null).toBeNull();
        state.stored.selfUseChoices_main = pulled;
        selfUseWanted._reset();
        await selfUseWanted.loadChoices();
        expect(selfUseWanted.getChoice(PROVOKE)).toBeNull();
        // A choice made after the Clear all, here or there, still applies, even from a clock behind it
        vi.setSystemTime(NOW + 50);
        expect(await selfUseWanted.setChoice(FRENZY, 'retransmute')).toBe(true);
        expect(selfUseWanted.getChoice(FRENZY)).toBe('retransmute');
        const newer = { v: 1, items: { [PROVOKE]: { mode: 'ignore', basis: 'unmarked', at: NOW + 200 } } };
        expect(readChoices(mergeChoiceRecords(state.stored.selfUseChoices_main, newer))[PROVOKE].mode).toBe('ignore');
    });
});

describe('sync', () => {
    test('the key is one the gist sync carries, and the marks key is unchanged', () => {
        expect(ownsKey('settings', 'selfUseChoices_main')).toBe(true);
        expect(ownsKey('settings', 'selfUseWanted_main')).toBe(true);
    });

    test('the fold keeps the newer stamp per item, a clear included, and never lets an unreadable record win', () => {
        const a = {
            v: 1,
            items: {
                [FRENZY]: { mode: 'retransmute', basis: 'marked', at: 1 },
                [PROVOKE]: { mode: 'ignore', basis: 'marked', at: 9 },
            },
        };
        const b = {
            v: 1,
            items: { [FRENZY]: { mode: null, at: 2 }, '/items/x': { mode: 'ignore', basis: 'marked', at: 3 } },
        };
        expect(mergeChoiceRecords(a, b).items).toEqual({
            [FRENZY]: { mode: null, at: 2 },
            [PROVOKE]: { mode: 'ignore', basis: 'marked', at: 9 },
            '/items/x': { mode: 'ignore', basis: 'marked', at: 3 },
        });
        expect(mergeChoiceRecords(b, a).items[FRENZY]).toEqual({ mode: null, at: 2 });
        expect(mergeChoiceRecords(a, undefined)).toBe(a);
        expect(mergeChoiceRecords(a, { v: 2, items: {} })).toBe(a);
        expect(mergeChoiceRecords(undefined, b)).toBe(b);
    });

    test('a stored record from a newer build is never replaced by one this build writes (a rollback)', () => {
        const newer = { v: 2, items: { [FRENZY]: { mode: 'ignore', at: 5 } }, extra: true };
        const ours = { v: 1, items: { [FRENZY]: { mode: 'retransmute', basis: 'marked', at: 1 } } };
        expect(mergeChoiceRecords(newer, ours)).toBe(newer);
        // Junk in storage is still replaced
        expect(mergeChoiceRecords('junk', ours)).toBe(ours);
        expect(mergeChoiceRecords({ v: 1, items: [] }, ours)).toBe(ours);
    });
});
