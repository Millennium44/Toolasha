/**
 * A backup restore keeps every sync away while it writes (`holdForRestore`), and none of them can stop it for good.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fake = vi.hoisted(() => ({ map: {}, refuse: false, restoreTabs: null, toasts: [], answer: null, asked: 0 }));
vi.mock('../../core/storage.js', () => {
    const probe = (key) => ({ found: fake.map[key] != null, value: fake.map[key] ?? null });
    return {
        default: {
            get restoreTabs() {
                return fake.restoreTabs;
            },
            flushAll: async () => {},
            get: async (key, _store, fallback = null) => fake.map[key] ?? fallback,
            tryGet: async (key) => probe(key),
            tryGetMany: async (keys) => new Map(keys.map((key) => [key, probe(key)])),
            damagedRecords: () => [],
            putAll: async (_store, entries) => {
                if (fake.refuse) return 0;
                Object.assign(fake.map, entries);
                return Object.keys(entries).length;
            },
        },
    };
});
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'sync_token' ? 'test' : key === 'sync_enabled'),
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
vi.mock('../../utils/toast.js', () => ({
    showToast: (message) => {
        fake.toasts.push(message);
        return { dismiss: () => {} };
    },
}));
vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: () => {
        fake.asked += 1;
        return new Promise((resolve) => (fake.answer = resolve));
    },
}));

const { SyncManager } = await import('./sync-manager.js');
const EPOCH = 'toolasha_sync_applyEpoch';

/** Web Locks for one exclusive name each: queued, `ifAvailable`, and an aborted wait */
function fakeLocks() {
    const held = new Set();
    const queues = new Map();
    return {
        held,
        async request(name, options, run) {
            if (held.has(name)) {
                if (options.ifAvailable) return run(null);
                const queue = queues.get(name) ?? queues.set(name, []).get(name);
                await new Promise((resolve, reject) => {
                    queue.push(resolve);
                    options.signal?.addEventListener('abort', () => {
                        if (!queue.includes(resolve)) return;
                        queue.splice(queue.indexOf(resolve), 1);
                        reject(new DOMException('Aborted', 'AbortError'));
                    });
                });
            }
            held.add(name);
            try {
                return await run({ name });
            } finally {
                const next = queues.get(name)?.shift();
                if (next) next();
                else held.delete(name);
            }
        },
    };
}

let locks;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    return { promise, resolve };
};
/** A sync in this tab that runs until told */
function running(manager, silent = true) {
    const { promise, resolve } = deferred();
    const outcome = manager._run('pull', silent, async () => {
        await promise;
        return { ok: true };
    });
    return { outcome, finish: resolve };
}

beforeEach(() => {
    Object.assign(fake, { map: {}, refuse: false, restoreTabs: null, toasts: [], answer: null, asked: 0 });
    for (const level of ['warn', 'error', 'info']) vi.spyOn(console, level).mockImplementation(() => {});
    locks = fakeLocks();
    vi.stubGlobal('navigator', { locks });
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('a backup restore and the syncs', () => {
    test('none runs, here or in another tab, until it lets go; a press here says why', async () => {
        const [mine, other] = [new SyncManager(), new SyncManager()];
        const hold = await mine.holdForRestore();
        expect(hold.ok).toBe(true);
        const operation = vi.fn(async () => ({ ok: true }));
        expect(await mine._run('push', false, operation)).toMatchObject({ ok: false, reason: 'busy' });
        expect(fake.toasts.at(-1)).toContain('A backup is being restored');
        expect(await other._run('push', true, operation)).toMatchObject({ skipped: true, reason: 'another-tab' });
        // Past the time a stuck sync is taken over
        mine.busySince = Date.now() - 6 * 60 * 1000;
        expect(await mine._run('push', true, operation)).toMatchObject({ reason: 'busy' });
        expect(operation).not.toHaveBeenCalled();

        await Promise.all([hold.release(), hold.release()]);
        expect(locks.held.size).toBe(0);
        expect(await mine._run('push', true, operation)).toEqual({ ok: true });
        expect(await other._run('push', true, operation)).toEqual({ ok: true });
    });

    test.each(['this tab', 'another tab'])('waits for one running in %s, and says so', async (where) => {
        const mine = new SyncManager();
        const sync = running(where === 'this tab' ? mine : new SyncManager());
        await tick();
        const onWait = vi.fn();
        let hold = null;
        const holding = (async () => (hold = await mine.holdForRestore({ onWait })))();
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(hold).toBeNull();
        expect(onWait).toHaveBeenCalledTimes(1);
        sync.finish();
        await holding;
        expect(hold.ok).toBe(true);
        expect(await sync.outcome).toEqual({ ok: true });
        hold.release();
    });

    test.each(['this tab', 'another tab'])('refuses after a while when one in %s never ends', async (where) => {
        const mine = new SyncManager();
        const theirs = where === 'this tab' ? mine : new SyncManager();
        const sync = running(theirs);
        await tick();
        const hold = await mine.holdForRestore({ waitMs: 150 });
        expect(hold).toMatchObject({ ok: false, message: expect.stringContaining('Nothing was changed') });
        // And has left everything as it was
        sync.finish();
        expect(await sync.outcome).toEqual({ ok: true });
        await tick();
        expect(await mine._run('push', true, async () => ({ ok: true }))).toEqual({ ok: true });
    });

    test('takes over one stuck in this tab, on its lock, unless it is writing', async () => {
        const [mine, other] = [new SyncManager(), new SyncManager()];
        const { promise, resolve } = deferred();
        let owned;
        const stuck = mine._run('pull', true, async (token) => {
            await promise;
            owned = mine._stillOwns(token);
            return { ok: true };
        });
        await tick();
        mine.busySince = Date.now() - 6 * 60 * 1000;
        mine._applying = 1;
        expect(await mine.holdForRestore({ waitMs: 50 })).toMatchObject({ ok: false });
        mine._applying = 0;

        const hold = await mine.holdForRestore({ waitMs: 50 });
        expect(hold.ok).toBe(true);
        resolve();
        await stuck;
        expect(owned).toBe(false);
        expect(await other._run('push', true, vi.fn())).toMatchObject({ reason: 'another-tab' });
        hold.release();
        await tick();
        expect(locks.held.size).toBe(0);
        expect(mine.busy).toBe(false);
    });

    test.each(['this tab', 'another tab'])(
        'one waiting on a dialog in %s does not hold it up, and stands down when answered',
        async (where) => {
            const mine = new SyncManager();
            const theirs = where === 'this tab' ? mine : new SyncManager();
            let owned;
            const paused = theirs._run('pull', false, async (token) => {
                await theirs._ask(token, { title: 'Which copy?', choices: [] });
                owned = theirs._stillOwns(token);
                return { ok: true };
            });
            await vi.waitFor(() => expect(fake.asked).toBe(1));
            const hold = await mine.holdForRestore({ waitMs: 50 });
            expect(hold.ok).toBe(true);
            fake.answer('pull');
            await tick();
            hold.release();
            await paused;
            expect(owned).toBe(false);
            await tick();
            expect(locks.held.size).toBe(0);
            expect(await theirs._run('push', true, async () => ({ ok: true }))).toEqual({ ok: true });
        }
    );

    test('one refused leaves a sync waiting on a dialog to go on when answered', async () => {
        const mine = new SyncManager();
        let owned;
        const paused = mine._run('pull', false, async (token) => {
            await mine._ask(token, { title: 'Which copy?', choices: [] });
            owned = mine._stillOwns(token);
            return { ok: true };
        });
        await vi.waitFor(() => expect(fake.asked).toBe(1));
        // The lock it let go of has gone to another tab
        const other = running(new SyncManager());
        await tick();
        expect(await mine.holdForRestore({ waitMs: 50 })).toMatchObject({ ok: false });
        other.finish();
        await other.outcome;
        fake.answer('pull');
        await paused;
        expect(owned).toBe(true);
    });

    test('one refused does not bring back a sync that ended while it waited', async () => {
        const mine = new SyncManager();
        const paused = mine._run('pull', false, async (token) => {
            await mine._ask(token, { title: 'Which copy?', choices: [] });
            return { ok: false, reason: 'cancelled' };
        });
        await vi.waitFor(() => expect(fake.asked).toBe(1));
        const other = running(new SyncManager());
        await tick();
        // Answered, it waits for the lock again; a third tab asks after it, and the restore last
        fake.answer(null);
        await tick();
        const third = deferred();
        void locks.request('toolasha-sync', {}, () => third.promise);
        const holding = mine.holdForRestore({ waitMs: 100 });
        other.finish();
        await Promise.all([other.outcome, paused]);
        expect(await holding).toMatchObject({ ok: false });
        third.resolve();
        await tick();
        expect(mine.busy).toBe(false);
        expect(await mine._run('push', true, async () => ({ ok: true }))).toEqual({ ok: true });
    });

    test('goes ahead without Web Locks, with locks refused, and with the mark not written', async () => {
        for (const stub of [{}, { locks: { request: () => Promise.reject(new Error('SecurityError')) } }]) {
            vi.stubGlobal('navigator', stub);
            const mine = new SyncManager();
            const hold = await mine.holdForRestore();
            expect(hold.ok).toBe(true);
            hold.release();
            expect(mine.busy).toBe(false);
        }
        vi.stubGlobal('navigator', { locks });
        fake.refuse = true;
        const hold = await new SyncManager().holdForRestore();
        expect(hold.ok).toBe(true);
        hold.release();
    });

    test('after one, this page syncs nothing until it reloads, and hands the schedule to a page that can', async () => {
        fake.restoreTabs = { needsReload: () => true };
        const mine = new SyncManager();
        const release = vi.fn();
        Object.assign(mine, { isLeader: true, leadership: { release } });
        const operation = vi.fn(async () => ({ ok: true }));
        for (const silent of [true, false]) {
            expect(await mine._run('pull', silent, operation)).toMatchObject({ ok: false, reason: 'restore-pending' });
        }
        expect(operation).not.toHaveBeenCalled();
        expect(fake.toasts).toEqual([expect.stringContaining('Reload this page')]);
        expect(release).toHaveBeenCalledTimes(1);
        expect(mine.isLeader).toBe(false);

        // One that wrote nothing
        fake.restoreTabs = { needsReload: () => false };
        expect(await mine._run('pull', true, operation)).toEqual({ ok: true });
    });

    test('a sync under way when another tab says it restored stands down before it writes', async () => {
        let restored = false;
        fake.restoreTabs = { needsReload: () => restored };
        const mine = new SyncManager();
        const owned = [];
        await mine._run('pull', true, async (token) => {
            owned.push(mine._stillOwns(token));
            restored = true;
            owned.push(mine._stillOwns(token));
            return { ok: true };
        });
        expect(owned).toEqual([true, false]);
    });

    test('recording the restore moves the mark a paused sync looks at', async () => {
        await new SyncManager().noteFullRestore({ stores: { settings: { a: 1 } } }, ['settings'], { settings: ['a'] });
        expect(fake.map[EPOCH]).toBeTruthy();
    });
});
