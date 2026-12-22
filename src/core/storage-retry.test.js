/**
 * An immediate folding write that fails is tried again by itself (`retry`), and never over a newer choice.
 * Runs the real core/storage.js over a fake IndexedDB, with the owed-edits ledger its callers use.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';

const game = vi.hoisted(() => ({ characterId: 'A' }));
vi.mock('./data-manager.js', () => ({
    default: { getCurrentCharacterId: () => game.characterId, getCurrentCharacterName: () => 'Main', on: () => {} },
}));

const { default: storage } = await import('./storage.js');
const { createOwedScopes, foldWantedList } = await import('../utils/owed-edits.js');
const { setClassOverride, classOverrideFor, _resetClassOverrides, loadClassOverrides } =
    await import('../utils/class-override.js');
const { default: actionPanelSort } = await import('../features/actions/action-panel-sort.js');

/** A BroadcastChannel stand-in a test speaks through as another tab */
class FakeChannel {
    static latest = null;
    constructor() {
        this.onmessage = null;
        FakeChannel.latest = this;
    }
    postMessage() {}
    close() {}
}

let fake;
let data;
let holds;
let scopes;

const edit = (key, id, wanted, options = {}) => {
    const owed = scopes.for(key);
    owed.note(id, wanted);
    const whole = [id];
    const save = owed.take({ shape: 'array', whole, apply: foldWantedList });
    return storage.set(key, whole, 'settings', true, {
        fold: save.fold,
        onLanded: save.onLanded,
        retry: true,
        ...options,
    });
};
const settle = () => vi.advanceTimersByTimeAsync(5);
const debounce = () => vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);
/** Another tab commits a value, and says so unless `quiet` */
const otherTab = (key, value, { quiet = false } = {}) => {
    data.set(key, value);
    if (!quiet) FakeChannel.latest.onmessage({ data: { storeName: 'settings', keys: [key] } });
};
const refusedEdit = async (key, id, wanted) => {
    holds.refuse = true;
    const answer = edit(key, id, wanted);
    await settle();
    expect(await answer).toBe(false);
    holds.refuse = false;
};

const resetStorage = () => {
    storage.cleanupPendingWrites();
    storage._retryGuards?.clear();
    storage._carriers.clear();
    storage._writeChannel = undefined;
    storage._closingForTeardown = false;
    storage._restorePendingKeys.clear();
    storage._dbNulledReason = null;
    storage._lastReconnectFailureAt = 0;
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {});
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetStorage();
    fake = createFakeDb({ list: ['x', 'y', 'z'], other: ['o'] });
    storage.db = fake.db;
    data = fake.data;
    holds = fake.holds;
    scopes = createOwedScopes();
});
afterEach(() => {
    resetStorage();
    storage.db = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('a refused immediate write goes out by itself', () => {
    test('after the debounce, folded onto the record, and once only', async () => {
        await refusedEdit('list', 'a', true);
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a']);
        expect(scopes.for('list').size).toBe(0);
        expect(storage._retryGuards?.size).toBe(0);

        // Landed is landed: what another tab does next stays
        data.set('list', ['x']);
        await debounce();
        await storage.flushAll();
        expect(data.get('list')).toEqual(['x']);
    });

    test('several refused edits go out together, the last choice of each', async () => {
        await refusedEdit('list', 'a', true);
        await refusedEdit('list', 'x', false);
        await refusedEdit('list', 'a', false);
        await refusedEdit('list', 'b', true);
        await debounce();
        expect(data.get('list')).toEqual(['y', 'z', 'b']);
        expect(scopes.for('list').size).toBe(0);
    });

    test('a record that is not there yet is created', async () => {
        await refusedEdit('new', 'a', true);
        await debounce();
        expect(data.get('new')).toEqual(['a']);
    });

    test('flushAll sends it, and so does the page close', async () => {
        await refusedEdit('list', 'a', true);
        await storage.flushAll();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a']);

        await refusedEdit('list', 'b', true);
        await storage.closeForTeardown();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a', 'b']);
    });

    test('it stops after one timed retry and a bounded number of flushes, and the next edit still carries it', async () => {
        await refusedEdit('list', 'a', true);
        holds.refuse = true;
        await debounce();
        expect(storage.saveDebounceTimers.size).toBe(0);
        for (let i = 0; i < 5; i++) await storage.flushAll();
        expect(storage.pendingWrites.size).toBe(0);
        expect(scopes.for('list').has('a')).toBe(true);

        holds.refuse = false;
        edit('list', 'b', true);
        await settle();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a', 'b']);
    });

    test('a newer edit saved meanwhile takes it along, and nothing is left to send', async () => {
        await refusedEdit('list', 'a', true);
        edit('list', 'a', false);
        await settle();
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
        expect(storage.pendingWrites.size).toBe(0);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
    });

    test('a write that commits after its timeout is not sent again', async () => {
        let release;
        holds.answer = new Promise((resolve) => (release = resolve));
        const answer = edit('list', 'a', true);
        await vi.advanceTimersByTimeAsync(storage.writeTimeoutMs + 10);
        expect(await answer).toBe(false);
        expect(storage.pendingWrites.size).toBe(1);
        holds.answer = null;
        release();
        await settle();
        expect(storage.pendingWrites.size).toBe(0);
        data.set('list', ['x']);
        await debounce();
        expect(data.get('list')).toEqual(['x']);
    });

    test('with no connection to be had, it is sent when there is one', async () => {
        storage.db = null;
        expect(await edit('list', 'a', true)).toBe(false);
        storage.db = fake.db;
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a']);
        expect(scopes.for('list').size).toBe(0);
    });

    test('without `retry` nothing is queued, as before', async () => {
        holds.refuse = true;
        edit('list', 'a', true, { retry: false });
        await settle();
        expect(storage.pendingWrites.size).toBe(0);
    });
});

describe('a retry never writes over a newer choice', () => {
    test('another tab changed the record: it stands down and the edit stays owed', async () => {
        await refusedEdit('list', 'x', false);
        otherTab('list', ['x', 'y', 'z', 'x2']);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'x2']);
        expect(scopes.for('list').has('x')).toBe(true);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('the same when the other tab was not heard: the record is not the one the first try read', async () => {
        await refusedEdit('list', 'x', false);
        otherTab('list', ['x', 'y'], { quiet: true });
        await storage.flushAll();
        expect(data.get('list')).toEqual(['x', 'y']);
        expect(scopes.for('list').has('x')).toBe(true);
    });

    test('the same when the other tab ended on the value it started from', async () => {
        await refusedEdit('list', 'a', true);
        otherTab('list', ['x', 'y', 'z', 'a']);
        otherTab('list', ['x', 'y', 'z']);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
    });

    test('a record deleted meanwhile is not brought back', async () => {
        await refusedEdit('list', 'a', true);
        data.delete('list');
        await debounce();
        expect(data.has('list')).toBe(false);
    });

    test('with no connection at the first try, a commit heard since is enough', async () => {
        storage.db = null;
        await edit('list', 'x', false);
        otherTab('list', ['x', 'q']);
        storage.db = fake.db;
        await debounce();
        expect(data.get('list')).toEqual(['x', 'q']);
    });

    test('with no connection and no way to hear other tabs, it waits for the next edit', async () => {
        vi.stubGlobal('BroadcastChannel', undefined);
        storage.db = null;
        await edit('list', 'a', true);
        storage.db = fake.db;
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
        expect(scopes.for('list').has('a')).toBe(true);
    });

    test('a commit to another key does not stop it', async () => {
        await refusedEdit('list', 'a', true);
        otherTab('other', ['o', 'p']);
        await debounce();
        expect(data.get('list')).toContain('a');
    });

    test('a plain replacement or a delete asked for since wins', async () => {
        await refusedEdit('list', 'a', true);
        storage.set('list', [], 'settings', true);
        await debounce();
        expect(data.get('list')).toEqual([]);
        await refusedEdit('list', 'a', true);
        storage.delete('list');
        await debounce();
        expect(data.has('list')).toBe(false);
    });

    test('a restore of the key drops it', async () => {
        await refusedEdit('list', 'a', true);
        await storage.beginRestore();
        data.set('list', ['restored']);
        storage.finishRestore(new Map([['settings', ['list']]]));
        await storage.endRestore();
        await debounce();
        expect(data.get('list')).toEqual(['restored']);
        storage._restorePendingKeys.clear();
    });

    test('a sync pull through this tab counts as newer, even one that leaves the record as it was', async () => {
        await refusedEdit('list', 'x', false);
        const pull = storage.putAll('settings', { list: ['x', 'y', 'z'] });
        await settle();
        await pull;
        await storage.flushAll();
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
        expect(scopes.for('list').has('x')).toBe(true);
    });
});

describe('a refused write and one already queued: the one asked for later is the newer word', () => {
    /** A debounced edit, as the panels that save on a delay make it */
    const queuedEdit = async (id, wanted, options = {}) => {
        const owed = scopes.for('list');
        owed.note(id, wanted);
        const save = owed.take({ shape: 'array', whole: [id], apply: foldWantedList });
        storage.set('list', [id], 'settings', false, {
            fold: save.fold,
            onLanded: save.onLanded,
            retry: true,
            ...options,
        });
        await settle();
    };
    const offline = async (work) => {
        storage.db = null;
        await work();
        storage.db = fake.db;
    };

    test.each([
        ['tick then untick', true, false, ['x', 'y', 'z']],
        ['untick then tick', false, true, ['x', 'y', 'z', 'a']],
    ])('same id, %s across a dropped connection: the second choice lands', async (_name, first, second, wanted) => {
        await queuedEdit('a', first);
        await offline(() => queuedEdit('a', second));
        await debounce();
        expect(data.get('list')).toEqual(wanted);
        expect(scopes.for('list').size).toBe(0);
        expect(storage._retryGuards.size).toBe(0);
    });

    test('two ids both land and neither stays owed, so a later edit does not undo another tab’s removal', async () => {
        await queuedEdit('a', true);
        await offline(() => queuedEdit('b', true));
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a', 'b']);
        expect(scopes.for('list').size).toBe(0);
        expect(storage._retryGuards.size).toBe(0);
        otherTab('list', ['x', 'y', 'z', 'a']);
        await queuedEdit('c', true);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a', 'c']);
    });

    test('several refused in a row go over the queued one, and all are told', async () => {
        await queuedEdit('a', true);
        await offline(async () => {
            await queuedEdit('b', true);
            await queuedEdit('a', false);
            await queuedEdit('d', true);
        });
        await storage.flushAll();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'b', 'd']);
        expect(scopes.for('list').size).toBe(0);
        expect(storage._retryGuards.size).toBe(0);
    });

    test('an abort tells both writers, and both go out on the next try', async () => {
        const told = [];
        const tell = (name) => ({
            onLanded: () => told.push(`${name} landed`),
            onRolledBack: () => told.push(`${name} rolled back`),
        });
        await queuedEdit('a', true, tell('first'));
        await offline(() => queuedEdit('b', true, tell('second')));
        holds.refuse = true;
        await debounce();
        expect(told).toEqual(['first rolled back', 'second rolled back']);
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
        holds.refuse = false;
        told.length = 0;
        await storage.flushAll();
        expect(told).toEqual(['first landed', 'second landed']);
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a', 'b']);
    });

    test('two quick clicks, the first commits and the second is refused: the second goes out by itself', async () => {
        let letFirstRun;
        holds.start = new Promise((resolve) => (letFirstRun = resolve));
        edit('list', 'a', true);
        await vi.advanceTimersByTimeAsync(1);
        // The second transaction waits behind the first, then aborts
        const real = fake.db.transaction;
        fake.db.transaction = (stores, mode) => {
            fake.db.transaction = real;
            const transaction = { objectStore: () => ({ get: () => ({}), put: () => ({}) }) };
            setTimeout(() => transaction.onabort(), 50);
            expect(mode).toBe('readwrite');
            return transaction;
        };
        edit('list', 'b', true);
        await vi.advanceTimersByTimeAsync(1);
        holds.start = null;
        letFirstRun();
        await vi.advanceTimersByTimeAsync(60);
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a']);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a', 'b']);
        expect(scopes.for('list').size).toBe(0);
    });

    test('an immediate edit refused over a queued plain write: both go out, in order', async () => {
        storage.set('list', ['plain'], 'settings');
        await refusedEdit('list', 'a', true);
        expect(storage.pendingWrites.size).toBe(1);
        await refusedEdit('list', 'b', true);
        await debounce();
        expect(data.get('list')).toEqual(['plain', 'a', 'b']);
        expect(scopes.for('list').size).toBe(0);
    });

    test('when the refused one must stand down, the write under it still goes out and only that one is told', async () => {
        await queuedEdit('a', true);
        await offline(() => queuedEdit('x', false));
        otherTab('list', ['x', 'new']);
        await debounce();
        // The queued edit folds onto what the other tab left, as any queued edit does
        expect(data.get('list')).toEqual(['x', 'new', 'a']);
        expect(scopes.for('list').has('a')).toBe(false);
        expect(scopes.for('list').has('x')).toBe(true);
    });

    test('a write queued after the refused one was asked for wins', async () => {
        holds.refuse = true;
        const first = edit('list', 'a', true);
        await queuedEdit('a', false);
        await first;
        holds.refuse = false;
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z']);
        expect(storage._retryGuards.size).toBe(0);
        expect(scopes.for('list').size).toBe(0);

        await refusedEdit('list', 'a', true);
        storage.set('list', ['reset'], 'settings');
        await debounce();
        expect(data.get('list')).toEqual(['reset']);
    });
});

describe('a write still waiting for a connection when a newer one goes ahead of it', () => {
    /** Ask for a write while the connection is lost, and bring the connection back between two polls */
    const waitingThenBack = async (ask) => {
        vi.spyOn(storage, '_reconnect').mockResolvedValue(undefined);
        storage.db = null;
        storage._dbNulledReason = 'closed';
        const answer = ask();
        await vi.advanceTimersByTimeAsync(50);
        storage.db = fake.db;
        return answer;
    };
    const editLater = (id, wanted) => {
        const owed = scopes.for('list');
        owed.note(id, wanted);
        const save = owed.take({ shape: 'array', whole: [id], apply: foldWantedList });
        return storage.set('list', [id], 'settings', false, {
            fold: save.fold,
            onLanded: save.onLanded,
            retry: true,
        });
    };

    test('an immediate one does not go over the newer choice the store refused', async () => {
        // Asked for first, awaited last: it is still polling when the connection returns
        let first;
        await waitingThenBack(() => {
            first = edit('list', 'a', false);
        });
        holds.refuse = true;
        const second = edit('list', 'a', true);
        await settle();
        expect(await second).toBe(false);
        holds.refuse = false;

        await vi.advanceTimersByTimeAsync(100);
        expect(await first).toBe(false);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a']);
        expect(scopes.for('list').size).toBe(0);
        expect(storage._retryGuards.size).toBe(0);
    });

    test('a debounced one does not take the place of the newer choice queued meanwhile', async () => {
        await waitingThenBack(() => {
            editLater('x', false);
        });
        editLater('x', true);
        editLater('b', true);
        await vi.advanceTimersByTimeAsync(100);
        await debounce();
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'b']);
        expect(scopes.for('list').size).toBe(0);
    });

    test('nor does it put a row back into a list cleared since', async () => {
        await waitingThenBack(() => {
            editLater('a', true);
        });
        storage.set('list', [], 'settings');
        await vi.advanceTimersByTimeAsync(100);
        await debounce();
        expect(data.get('list')).toEqual([]);
    });

    test('with nothing newer it is written when the connection is back', async () => {
        await waitingThenBack(() => {
            edit('list', 'a', true);
        });
        edit('other', 'p', true);
        await vi.advanceTimersByTimeAsync(110);
        expect(data.get('list')).toEqual(['x', 'y', 'z', 'a']);
        expect(data.get('other')).toEqual(['o', 'p']);
    });
});

describe('through the callers', () => {
    test('a pin refused just before a character switch lands on the character it was made on', async () => {
        game.characterId = 'A';
        data.set('pinnedActions_A', ['/actions/one']);
        data.set('pinnedActions_B', ['/actions/two']);
        const start = actionPanelSort.initialize();
        await settle();
        await start;
        holds.refuse = true;
        actionPanelSort.togglePin('/actions/three');
        await settle();
        holds.refuse = false;
        game.characterId = 'B';
        await debounce();
        expect(data.get('pinnedActions_A')).toEqual(['/actions/one', '/actions/three']);
        expect(data.get('pinnedActions_B')).toEqual(['/actions/two']);
        game.characterId = 'A';
    });

    test('a class override refused by the store lands by itself, unless another tab chose since', async () => {
        _resetClassOverrides();
        const loaded = loadClassOverrides();
        await settle();
        await loaded;
        holds.refuse = true;
        setClassOverride('Alice', 'mage');
        await settle();
        const key = [...storage.pendingWrites.keys()][0].slice('settings:'.length);
        holds.refuse = false;
        await debounce();
        expect(data.get(key).alice.value).toBe('mage');

        holds.refuse = true;
        setClassOverride('Alice', 'ranged');
        await settle();
        holds.refuse = false;
        otherTab(key, { alice: { value: 'melee', at: Date.now() } });
        await debounce();
        expect(data.get(key).alice.value).toBe('melee');
        expect(classOverrideFor('Alice')).toBe('ranged');
        _resetClassOverrides();
    });
});
