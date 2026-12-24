/** @vitest-environment happy-dom */
/**
 * The self-use keep list: per character, persisted whole in the settings store
 * as `selfUseWanted_<characterId>`, cached for the tooltip's synchronous reads,
 * and never written over another character's list when a switch lands inside
 * a read.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 'main',
    stored: {},
    writes: [],
    /** Fired once per read, after the value is in hand — lets a test land a switch inside one */
    onRead: null,
    itemDetailMap: {},
    /** `storage.onWrite` listeners, to announce another tab's write through */
    writeListeners: new Set(),
    /** Reads cannot be made while set */
    failReads: false,
    /** The `selfUse_markMeaning` setting; absent means the default */
    meaning: undefined,
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key, _store, fallback) => {
            if (state.failReads) return fallback;
            const value = key in state.stored ? state.stored[key] : fallback;
            state.onRead?.();
            // A held read answers with what was stored when it started, once the test releases it
            if (state.holdReads) return new Promise((resolve) => state.heldReads.push(() => resolve(value)));
            return value;
        },
        tryGet: async (key) => {
            if (state.failReads) return null;
            const found = key in state.stored;
            const value = found ? state.stored[key] : null;
            state.onRead?.();
            // A held read answers with what was stored when it started, once the test releases it
            if (state.holdReads) {
                return new Promise((resolve) => state.heldReads.push(() => resolve({ found, value })));
            }
            return { found, value };
        },
        setJSON: async (key, value, store) => {
            state.writes.push({ key, store });
            state.stored[key] = value;
        },
        // One read-fold-write transaction over what is stored, the way core/storage.js runs it
        update: async (key, mutate, store) => {
            const found = key in state.stored;
            const current = state.stored[key];
            state.onRead?.();
            const next = mutate(current, found);
            if (next === undefined) return { written: false, value: current };
            state.writes.push({ key, store });
            state.stored[key] = next;
            return { written: true, value: next };
        },
        // One transaction over several keys, the way core/storage.js runs it
        updateMany: async (store, keys, mutate) => {
            const values = {};
            for (const key of keys) values[key] = state.stored[key];
            state.onRead?.();
            const entries = mutate({ ...values });
            if (entries === undefined) return { values, written: [] };
            for (const key of Object.keys(entries)) state.writes.push({ key, store });
            Object.assign(state.stored, entries);
            return { values: { ...values, ...entries }, written: Object.keys(entries) };
        },
        onWrite: (listener) => {
            state.writeListeners.add(listener);
            return () => state.writeListeners.delete(listener);
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (id, fallback) => (id === 'selfUse_markMeaning' && state.meaning ? state.meaning : fallback),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => state.charId,
        getInitClientData: () => ({ itemDetailMap: state.itemDetailMap }),
    },
}));

const {
    default: selfUseWanted,
    STORAGE_KEY_PREFIX,
    getMarkMeaning,
    mergeMarkRecords,
    isKeptForSelfUse,
    keptSignature,
    keepChipLabel,
    selfUseFootnote,
    buildKeepChipHTML,
} = await import('./self-use-wanted.js');
const { ownsKey } = await import('../sync/sync-ownership.js');
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

beforeEach(() => {
    state.charId = 'main';
    state.stored = {};
    state.writes = [];
    state.onRead = null;
    state.itemDetailMap = {};
    selfUseWanted._reset();
    state.writeListeners = new Set();
    state.holdReads = false;
    state.heldReads = [];
    state.meaning = undefined;
});

/** The stored shape of a list: the stamped record */
const rec = (items) => ({ v: 2, items });
const written = (items) => ({ v: 3, items });

/** Another tab committed `value` under `key` and announced it */
const otherTabWrites = (key, value, storeName = 'settings') => {
    state.stored[key] = value;
    for (const listener of state.writeListeners) listener({ storeName, keys: [key], origin: 'remote' });
};
const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('a sync pull', () => {
    test('re-reads the marks and tells the listeners, which another tab write announcement would not', async () => {
        await selfUseWanted.load();
        const listener = vi.fn();
        selfUseWanted.onChange(listener);
        // The pull writes through this tab's own storage: no remote `onWrite` announcement follows
        state.stored.selfUseWanted_main = rec(['/items/frenzy']);

        announceSyncPullApplied({ settings: ['selfUseWanted_main'] });
        await settle();

        expect(selfUseWanted.getCached()).toEqual(['/items/frenzy']);
        expect(listener).toHaveBeenCalledTimes(1);
    });

    test('another character, another store, or an unloaded cache is left alone', async () => {
        state.stored.selfUseWanted_main = rec(['/items/frenzy']);
        announceSyncPullApplied({ settings: ['selfUseWanted_main'] });
        await settle();
        expect(selfUseWanted.getCached()).toEqual([]);

        await selfUseWanted.load();
        state.stored.selfUseWanted_main = rec(['/items/puncture']);
        announceSyncPullApplied({ settings: ['selfUseWanted_other'] });
        announceSyncPullApplied({ other: ['selfUseWanted_main'] });
        await settle();
        expect(selfUseWanted.getCached()).toEqual(['/items/frenzy']);
    });
});

describe('another tab', () => {
    test('two writes heard before either re-read answers: the later read wins whatever order they land', async () => {
        await selfUseWanted.load();
        state.holdReads = true;
        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy']));
        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy', '/items/puncture']));
        const [older, newer] = state.heldReads;

        older();
        await settle();
        newer();
        await settle();
        expect(selfUseWanted.getCached()).toEqual(['/items/frenzy', '/items/puncture']);
    });

    test('a later read that lands first is not overwritten by the earlier one', async () => {
        await selfUseWanted.load();
        state.holdReads = true;
        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy']));
        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy', '/items/puncture']));
        const [older, newer] = state.heldReads;

        newer();
        await settle();
        older();
        await settle();
        expect(selfUseWanted.getCached()).toEqual(['/items/frenzy', '/items/puncture']);
    });

    test("this tab's own change beats a re-read that started before it, and a fresh read follows", async () => {
        await selfUseWanted.load();
        state.holdReads = true;
        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy']));
        const [stale] = state.heldReads;

        await selfUseWanted.setKept('/items/puncture', true);
        expect(selfUseWanted.getCached()).toEqual(['/items/frenzy', '/items/puncture']);

        stale();
        await settle();
        expect(selfUseWanted.getCached()).toEqual(['/items/frenzy', '/items/puncture']);
        // The read taken after the change agrees with it
        state.heldReads.at(-1)();
        await settle();
        expect(selfUseWanted.getCached()).toEqual(['/items/frenzy', '/items/puncture']);
    });

    test("a mark made in another tab reaches this tab's cache and its listeners", async () => {
        await selfUseWanted.load();
        const heard = vi.fn();
        selfUseWanted.onChange(heard);

        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy']));
        await settle();

        expect(selfUseWanted.isMarked('/items/frenzy')).toBe(true);
        expect(heard).toHaveBeenCalledTimes(1);
    });

    test('a chip on screen is relabelled when another tab marks its item', async () => {
        await selfUseWanted.load();
        const chip = document.createElement('span');
        chip.className = 'toolasha-selfuse-keep-chip';
        chip.setAttribute('data-item-hrid', '/items/frenzy');
        document.body.appendChild(chip);

        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy']));
        await settle();
        expect(chip.textContent).toBe('☑ Sell (not kept) (K)');
        chip.remove();
    });

    test("another character's key, another store, or this tab's own write reloads nothing", async () => {
        await selfUseWanted.load();
        const heard = vi.fn();
        selfUseWanted.onChange(heard);

        otherTabWrites('selfUseWanted_alt', rec(['/items/frenzy']));
        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy']), 'networthHistory');
        state.stored.selfUseWanted_main = rec(['/items/puncture']);
        for (const listener of state.writeListeners) {
            listener({ storeName: 'settings', keys: ['selfUseWanted_main'], origin: 'commit' });
        }
        await settle();

        expect(heard).not.toHaveBeenCalled();
        expect(selfUseWanted.isMarked('/items/frenzy')).toBe(false);
    });

    test('a change made in another tab while nobody listened is read when listening resumes', async () => {
        await selfUseWanted.load();
        selfUseWanted.stopWatching();
        // Committed while this tab was not listening, so never announced to it
        state.stored.selfUseWanted_main = rec(['/items/frenzy']);

        expect(await selfUseWanted.load()).toEqual(['/items/frenzy']);
        expect(selfUseWanted.isMarked('/items/frenzy')).toBe(true);
        expect(state.writeListeners.size).toBe(1);
    });

    test('a stop during the first read leaves no adopted cache without a subscription', async () => {
        state.stored.selfUseWanted_main = rec(['/items/frenzy']);
        state.holdReads = true;
        const pending = selfUseWanted.load();
        await settle();
        selfUseWanted.stopWatching();
        state.heldReads[0]();
        await pending;

        expect(selfUseWanted.getCached()).toEqual([]);
        expect(state.writeListeners.size).toBe(0);
        // The next load listens again and reads afresh
        state.holdReads = false;
        expect(await selfUseWanted.load()).toEqual(['/items/frenzy']);
        expect(state.writeListeners.size).toBe(1);
    });

    test('teardown stops listening', async () => {
        await selfUseWanted.load();
        expect(state.writeListeners.size).toBe(1);
        selfUseWanted.stopWatching();
        expect(state.writeListeners.size).toBe(0);
    });
});

describe('a read that fails', () => {
    test('after another tab wrote leaves the cached marks as they are', async () => {
        state.stored.selfUseWanted_main = { v: 3, items: ['/items/a'] };
        await selfUseWanted.load();
        state.failReads = true;
        for (const listener of state.writeListeners) {
            listener({ storeName: 'settings', keys: ['selfUseWanted_main'], origin: 'remote' });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(selfUseWanted.getCached()).toEqual(['/items/a']);
    });

    test('is not kept as an empty list: the next use reads again', async () => {
        state.stored.selfUseWanted_main = { v: 3, items: ['/items/a'] };
        state.failReads = true;
        expect([...(await selfUseWanted.getSet())]).toEqual([]);

        state.failReads = false;
        expect([...(await selfUseWanted.getSet())]).toEqual(['/items/a']);
    });
});

describe('marking items', () => {
    test('a new character starts with nothing marked', async () => {
        expect([...(await selfUseWanted.getSet())]).toEqual([]);
    });

    test('toggle adds an hrid for the current character, persists it, and removes it again', async () => {
        expect(await selfUseWanted.toggle('/items/frenzy')).toBe(true);
        expect(state.stored.selfUseWanted_main).toMatchObject(written(['/items/frenzy']));
        expect(state.writes).toContainEqual({ key: 'selfUseWanted_main', store: 'settings' });
        expect(selfUseWanted.isMarked('/items/frenzy')).toBe(true);

        expect(await selfUseWanted.toggle('/items/frenzy')).toBe(false);
        expect(state.stored.selfUseWanted_main).toMatchObject(written([]));
        expect(selfUseWanted.isMarked('/items/frenzy')).toBe(false);
    });

    test('a mark survives a reload: a fresh cache reads it back', async () => {
        await selfUseWanted.setKept('/items/frenzy', true);
        selfUseWanted._reset();
        expect((await selfUseWanted.getSet()).has('/items/frenzy')).toBe(true);
    });

    test('clear empties the list', async () => {
        await selfUseWanted.setKept('/items/frenzy', true);
        await selfUseWanted.setKept('/items/puncture', true);
        expect(await selfUseWanted.clear()).toBe(true);
        expect(state.stored.selfUseWanted_main).toMatchObject(written([]));
    });

    test('a listener hears every change', async () => {
        const heard = vi.fn();
        const off = selfUseWanted.onChange(heard);
        await selfUseWanted.toggle('/items/frenzy');
        await selfUseWanted.clear();
        off();
        await selfUseWanted.toggle('/items/frenzy');
        expect(heard).toHaveBeenCalledTimes(2);
    });

    test('a stored list is read defensively: junk and duplicates dropped', async () => {
        state.stored.selfUseWanted_main = rec(['/items/frenzy', '/items/frenzy', 42, null, 'frenzy']);
        expect([...(await selfUseWanted.getSet())]).toEqual(['/items/frenzy']);
    });
});

describe('changes land on what is stored', () => {
    test('a mark made in another tab is kept when this tab marks another item', async () => {
        await selfUseWanted.load();
        // Committed by another tab, not yet heard here
        state.stored.selfUseWanted_main = rec(['/items/puncture']);

        await selfUseWanted.setKept('/items/frenzy', true);

        expect(state.stored.selfUseWanted_main).toMatchObject(written(['/items/puncture', '/items/frenzy']));
        expect(selfUseWanted.getCached()).toEqual(['/items/puncture', '/items/frenzy']);
    });

    test('a removal made in another tab is not undone by a later change here', async () => {
        state.stored.selfUseWanted_main = rec(['/items/frenzy', '/items/puncture']);
        await selfUseWanted.load();
        state.stored.selfUseWanted_main = rec(['/items/puncture']);

        await selfUseWanted.setKept('/items/puncture', false);

        expect(state.stored.selfUseWanted_main).toMatchObject(written([]));
    });

    test('two quick removals both land', async () => {
        state.stored.selfUseWanted_main = rec(['/items/frenzy', '/items/puncture', '/items/fierce_aura']);
        await selfUseWanted.load();
        await Promise.all([
            selfUseWanted.setKept('/items/frenzy', false),
            selfUseWanted.setKept('/items/puncture', false),
        ]);
        expect(state.stored.selfUseWanted_main).toMatchObject(written(['/items/fierce_aura']));
        expect(selfUseWanted.getCached()).toEqual(['/items/fierce_aura']);
    });
});

describe('per character', () => {
    test("another character's list is separate", async () => {
        await selfUseWanted.setKept('/items/frenzy', true);
        state.charId = 'alt';
        expect((await selfUseWanted.getSet()).has('/items/frenzy')).toBe(false);
        expect(selfUseWanted.isMarked('/items/frenzy')).toBe(false);
        await selfUseWanted.setKept('/items/puncture', true);
        expect(state.stored.selfUseWanted_alt).toMatchObject(written(['/items/puncture']));
        expect(state.stored.selfUseWanted_main).toMatchObject(written(['/items/frenzy']));

        state.charId = 'main';
        expect([...(await selfUseWanted.getSet())]).toEqual(['/items/frenzy']);
    });

    test("a switch landing inside a cold read writes nothing over the newcomer's list", async () => {
        state.stored.selfUseWanted_alt = rec(['/items/puncture']);
        state.onRead = () => {
            state.charId = 'alt';
        };
        expect(await selfUseWanted.toggle('/items/frenzy')).toBeNull();
        expect(state.stored.selfUseWanted_alt).toEqual(rec(['/items/puncture']));
        expect(state.stored.selfUseWanted_main).toBeUndefined();
    });
});

describe('sync', () => {
    test('the key is one the gist sync carries', () => {
        expect(ownsKey('settings', `${STORAGE_KEY_PREFIX}_123456`)).toBe(true);
        expect(ownsKey('settings', 'selfUseWanted_default')).toBe(true);
    });
});

describe('which tooltips get the chip', () => {
    test('anything a decompose or transmute yields, and the alchemy bonus drops', () => {
        state.itemDetailMap = {
            '/items/cheese_sword': { alchemyDetail: { decomposeItems: [{ itemHrid: '/items/cheese', count: 18 }] } },
            '/items/vampirism': {
                alchemyDetail: { transmuteDropTable: [{ itemHrid: '/items/frenzy', dropRate: 1 }] },
            },
            '/items/apple': {},
        };
        expect(selfUseWanted.isAlchemyOutput('/items/cheese')).toBe(true);
        expect(selfUseWanted.isAlchemyOutput('/items/frenzy')).toBe(true);
        expect(selfUseWanted.isAlchemyOutput('/items/small_artisans_crate')).toBe(true);
        expect(selfUseWanted.isAlchemyOutput('/items/apple')).toBe(false);
    });
});

describe('what a K mark means', () => {
    const marked = new Set(['/items/frenzy']);

    test('the default is sell', () => {
        expect(getMarkMeaning()).toBe('sell');
        state.meaning = 'nonsense';
        expect(getMarkMeaning()).toBe('sell');
    });

    test('sell mode keeps everything but the marked outputs', () => {
        expect(isKeptForSelfUse('/items/frenzy', marked)).toBe(false);
        expect(isKeptForSelfUse('/items/puncture', marked)).toBe(true);
    });

    test('keep mode keeps the marked outputs', () => {
        state.meaning = 'keep';
        expect(getMarkMeaning()).toBe('keep');
        expect(isKeptForSelfUse('/items/frenzy', marked)).toBe(true);
        expect(isKeptForSelfUse('/items/puncture', marked)).toBe(false);
    });

    test('without a list in hand the cached marks are read, in either mode', async () => {
        await selfUseWanted.setKept('/items/frenzy', true);
        expect(isKeptForSelfUse('/items/frenzy')).toBe(false);
        expect(isKeptForSelfUse('/items/puncture')).toBe(true);
        state.meaning = 'keep';
        expect(isKeptForSelfUse('/items/frenzy')).toBe(true);
        // The stored marks themselves did not change
        expect(state.stored.selfUseWanted_main).toMatchObject(written(['/items/frenzy']));
    });

    test('a cache keyed on the signature changes with the mode and with the marks', () => {
        const sell = keptSignature(marked);
        state.meaning = 'keep';
        const keep = keptSignature(marked);
        expect(sell).not.toBe(keep);
        expect(keptSignature(new Set(['/items/puncture']))).not.toBe(keep);
        expect(keptSignature(new Set(['/items/b', '/items/a']))).toBe(keptSignature(new Set(['/items/a', '/items/b'])));
    });

    test('the chip and footnote follow the mode', () => {
        expect(keepChipLabel(false)).toBe('☐ Sell (K)');
        expect(keepChipLabel(true)).toBe('☑ Sell (not kept) (K)');
        expect(buildKeepChipHTML('/items/frenzy', false)).toContain('Sell (K)');
        expect(selfUseFootnote()).toBe(
            'Self-use: marked outputs sold after tax, the rest kept at what you would pay. K on a tooltip marks it sold.'
        );
        state.meaning = 'keep';
        expect(keepChipLabel(false)).toBe('☐ Keep (K)');
        expect(keepChipLabel(true)).toBe('☑ Kept (K)');
        expect(selfUseFootnote()).toBe(
            'Self-use: kept outputs at what you would pay, the rest sold after tax. K on a tooltip marks it kept.'
        );
    });
});

describe('marks from before the default flipped to sell', () => {
    const OLD = ['/items/frenzy', '/items/puncture'];

    test('a bare array reads as no marks, whatever the mode', async () => {
        state.stored.selfUseWanted_main = OLD;
        expect(await selfUseWanted.load()).toEqual([]);
        state.meaning = 'keep';
        expect(isKeptForSelfUse('/items/frenzy')).toBe(false);
    });

    test('JSON text of an old array reads as no marks too', async () => {
        state.stored.selfUseWanted_main = JSON.stringify(OLD);
        expect(await selfUseWanted.load()).toEqual([]);
    });

    test('the first load rewrites the old record as an empty stamped one', async () => {
        state.stored.selfUseWanted_main = OLD;
        await selfUseWanted.load();
        await settle();
        expect(state.stored.selfUseWanted_main).toMatchObject(written([]));
    });

    test('a character with nothing stored is not given a record', async () => {
        await selfUseWanted.load();
        await settle();
        expect(state.stored.selfUseWanted_main).toBeUndefined();
        expect(state.writes).toEqual([]);
    });

    test('a new mark over an old record starts a fresh list, not the old marks', async () => {
        state.stored.selfUseWanted_main = OLD;
        await selfUseWanted.setKept('/items/fierce_aura', true);
        expect(state.stored.selfUseWanted_main).toMatchObject(written(['/items/fierce_aura']));
    });

    test('new marks survive a second startup', async () => {
        state.stored.selfUseWanted_main = OLD;
        await selfUseWanted.setKept('/items/fierce_aura', true);
        selfUseWanted._reset();
        expect(await selfUseWanted.load()).toEqual(['/items/fierce_aura']);
        await settle();
        expect(state.stored.selfUseWanted_main).toMatchObject(written(['/items/fierce_aura']));
    });

    test('a record another tab stamped while the old one was being retired is left alone', async () => {
        state.stored.selfUseWanted_main = OLD;
        let reads = 0;
        state.onRead = () => {
            reads += 1;
            // Lands after the load read the old record, before the retiring transaction reads it
            if (reads === 1) state.stored.selfUseWanted_main = rec(['/items/fierce_aura']);
        };
        await selfUseWanted.load();
        await settle();
        expect(state.stored.selfUseWanted_main).toEqual(rec(['/items/fierce_aura']));
    });
});

describe('legacy marks that appear after load', () => {
    test('a bare-array record written by another tab is rewritten stamped-empty', async () => {
        await selfUseWanted.load();
        otherTabWrites('selfUseWanted_main', ['/items/frenzy', '/items/puncture']);
        await settle();
        expect(selfUseWanted.getCached()).toEqual([]);
        expect(state.stored.selfUseWanted_main).toMatchObject(written([]));
    });

    test('a stamped record written by another tab is left as it is', async () => {
        await selfUseWanted.load();
        otherTabWrites('selfUseWanted_main', rec(['/items/frenzy']));
        await settle();
        expect(state.stored.selfUseWanted_main).toEqual(rec(['/items/frenzy']));
        expect(state.writes).toEqual([]);
    });
});

describe('the sync fold of the marks', () => {
    const OLD = ['/items/frenzy'];
    const NEW = rec(['/items/puncture']);

    test('a stamped record beats an unstamped one, in either order', () => {
        expect(mergeMarkRecords(NEW, OLD)).toBe(NEW);
        expect(mergeMarkRecords(OLD, NEW)).toBe(NEW);
        expect(mergeMarkRecords(NEW, JSON.stringify(OLD))).toBe(NEW);
    });

    test('two v2 records settle on the incoming one whole; two old ones too', () => {
        const other = rec(['/items/fierce_aura']);
        expect(mergeMarkRecords(NEW, other)).toBe(other);
        expect(mergeMarkRecords(OLD, ['/items/b'])).toEqual(['/items/b']);
    });

    test('it is registered for every character key and only the marks', async () => {
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        const registration = mergeForKey('settings', 'selfUseWanted_123');
        expect(registration?.label).toBe('Self-use marks');
        expect(registration.merge(OLD, rec([]))).toEqual(mergeMarkRecords(OLD, rec([])));
        expect(mergeForKey('settings', 'somethingElse_123')?.label).not.toBe('Self-use marks');
    });

    test('an old-shape record from the gist does not resurrect after a clear', async () => {
        // This device updated and holds a stamped (here: empty) record
        state.stored.selfUseWanted_main = rec([]);
        const folded = mergeMarkRecords(state.stored.selfUseWanted_main, OLD);
        expect(folded).toEqual(rec([]));
        state.stored.selfUseWanted_main = folded;
        expect(await selfUseWanted.load()).toEqual([]);
    });
});

describe('the sync fold goes per item (#1416)', () => {
    const v3 = (items, stamps, clearedAt) => ({
        v: 3,
        items,
        ...(stamps ? { stamps } : {}),
        ...(clearedAt ? { clearedAt } : {}),
    });

    /** One device's record after it presses through the real writer, from a shared starting record */
    async function deviceAfter(base, now, press) {
        state.stored = { selfUseWanted_main: base };
        selfUseWanted._reset();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        try {
            await press();
        } finally {
            clock.mockRestore();
        }
        return state.stored.selfUseWanted_main;
    }

    test('two devices that each changed a different item keep both changes, in either order', async () => {
        const base = rec(['/items/frenzy', '/items/puncture']);
        const a = await deviceAfter(base, 1000, () => selfUseWanted.setKept('/items/fierce_aura', true));
        const b = await deviceAfter(base, 2000, () => selfUseWanted.setKept('/items/frenzy', false));
        for (const folded of [mergeMarkRecords(a, b), mergeMarkRecords(b, a)]) {
            expect([...folded.items].sort()).toEqual(['/items/fierce_aura', '/items/puncture']);
        }
    });

    test('the same item changed on both: the later stamp wins, in either order', () => {
        const marked = v3(['/items/frenzy'], { '/items/frenzy': 2000 });
        const unmarked = v3([], { '/items/frenzy': 1000 });
        expect(mergeMarkRecords(marked, unmarked).items).toEqual(['/items/frenzy']);
        expect(mergeMarkRecords(unmarked, marked).items).toEqual(['/items/frenzy']);
        const laterOff = v3([], { '/items/frenzy': 3000 });
        expect(mergeMarkRecords(marked, laterOff).items).toEqual([]);
        expect(mergeMarkRecords(laterOff, marked).items).toEqual([]);
    });

    test('an unmark holds against an older mark from the other device, and is not resurrected', async () => {
        const base = rec(['/items/frenzy']);
        const older = await deviceAfter(base, 1000, () => selfUseWanted.setKept('/items/puncture', true));
        const removed = await deviceAfter(base, 2000, () => selfUseWanted.setKept('/items/frenzy', false));
        expect(removed.stamps['/items/frenzy']).toBe(2000);
        for (const folded of [mergeMarkRecords(older, removed), mergeMarkRecords(removed, older)]) {
            expect(folded.items).toEqual(['/items/puncture']);
            // The tombstone travels on, so a third device's older stamped mark still loses to it
            const stale = v3(['/items/frenzy'], { '/items/frenzy': 500 });
            expect(mergeMarkRecords(folded, stale).items).toEqual(['/items/puncture']);
            expect(mergeMarkRecords(stale, folded).items).toEqual(['/items/puncture']);
        }
    });

    test('a v2 record (what an older build writes) and a v3 one settle on the incoming one whole', () => {
        // This build marked frenzy; an older build then pulled it, unmarked frenzy and wrote v2, dropping stamps
        const stamped = v3(['/items/frenzy'], { '/items/frenzy': 1000 });
        const olderBuildWrite = rec([]);
        // Pulling the older build's write here: its later unmark holds, the stamp does not overrule it
        expect(mergeMarkRecords(stamped, olderBuildWrite)).toBe(olderBuildWrite);
        // And this device's copy as the incoming side wins whole, as before the stamps
        expect(mergeMarkRecords(olderBuildWrite, stamped)).toBe(stamped);
    });

    test('a fold of stamped changes gives the same record in either argument order', () => {
        const a = v3(['/items/puncture', '/items/frenzy'], { '/items/frenzy': 1000, '/items/puncture': 1500 });
        const b = v3(['/items/fierce_aura'], { '/items/fierce_aura': 2000 });
        expect(mergeMarkRecords(a, b)).toEqual(mergeMarkRecords(b, a));
        expect(mergeMarkRecords(a, b).items).toEqual(['/items/fierce_aura', '/items/frenzy', '/items/puncture']);
    });

    test('a record from a newer build is never folded: the stored one stays, either way', () => {
        const newer = { v: 4, items: ['/items/frenzy'], other: 1 };
        const mine = v3(['/items/puncture'], { '/items/puncture': 1000 });
        expect(mergeMarkRecords(newer, mine)).toBe(newer);
        expect(mergeMarkRecords(mine, newer)).toBe(mine);
    });

    test('a mark is never written over a record from a newer build', async () => {
        const newer = { v: 4, items: ['/items/frenzy'], other: 1 };
        state.stored.selfUseWanted_main = newer;
        expect(await selfUseWanted.setKept('/items/puncture', true)).toBeNull();
        expect(state.stored.selfUseWanted_main).toBe(newer);
        // Its marks still read
        expect(await selfUseWanted.load()).toEqual(['/items/frenzy']);
    });

    test('folding a record with itself changes nothing, and a fold is stable', () => {
        const a = v3(['/items/frenzy'], { '/items/frenzy': 1000, '/items/puncture': 2000 }, 500);
        expect(mergeMarkRecords(a, a)).toEqual(a);
        const folded = mergeMarkRecords(a, v3(['/items/fierce_aura'], { '/items/fierce_aura': 3000 }));
        expect(mergeMarkRecords(folded, folded)).toEqual(folded);
    });

    test('Unmark all also unmarks what another device marked before it, but not after', async () => {
        const base = rec(['/items/frenzy']);
        const cleared = await deviceAfter(base, 2000, () => selfUseWanted.clear());
        expect(cleared.items).toEqual([]);
        expect(cleared.clearedAt).toBeGreaterThanOrEqual(2000);
        const before = v3(['/items/frenzy', '/items/puncture'], { '/items/puncture': 1500 });
        const after = v3(['/items/fierce_aura'], { '/items/fierce_aura': 9000 });
        expect(mergeMarkRecords(cleared, before).items).toEqual([]);
        expect(mergeMarkRecords(before, cleared).items).toEqual([]);
        expect(mergeMarkRecords(cleared, after).items).toEqual(['/items/fierce_aura']);
        expect(mergeMarkRecords(after, cleared).items).toEqual(['/items/fierce_aura']);
    });

    test('Unmark all also unmarks an unstamped inherited mark, in either order', async () => {
        const cleared = v3([], undefined, 2000);
        const other = v3(['/items/frenzy', '/items/puncture'], { '/items/puncture': 1000 });
        expect(mergeMarkRecords(cleared, other).items).toEqual([]);
        expect(mergeMarkRecords(other, cleared).items).toEqual([]);
        // A stored record whose items still hold an unstamped mark at or under its floor reads it unmarked
        state.stored.selfUseWanted_main = v3(
            ['/items/frenzy', '/items/fierce_aura'],
            { '/items/fierce_aura': 3000 },
            2000
        );
        expect(await selfUseWanted.load()).toEqual(['/items/fierce_aura']);
        // And a write over it does not carry the floored mark on
        await selfUseWanted.setKept('/items/puncture', true);
        expect([...state.stored.selfUseWanted_main.items].sort()).toEqual(['/items/fierce_aura', '/items/puncture']);
    });

    test('a written record keeps the v2 reading: live marks only in items, a tombstone only in stamps', async () => {
        state.stored.selfUseWanted_main = rec(['/items/frenzy', '/items/puncture']);
        await selfUseWanted.setKept('/items/frenzy', false);
        const written = state.stored.selfUseWanted_main;
        expect(written.v).toBeGreaterThanOrEqual(2);
        expect(written.items).toEqual(['/items/puncture']);
        // Only the flipped item is stamped: an untouched mark never overrules another device's later change
        expect(Object.keys(written.stamps)).toEqual(['/items/frenzy']);
    });
});
