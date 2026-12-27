/**
 * @vitest-environment happy-dom
 *
 * A backup restored in one tab while others are open: real storage and importer per tab, over one shared database.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeBrowser, createFakeDb } from '../__fixtures__/fake-idb.js';

/** Channels that pass a message to every other open one up to 3 ms later, copied and in order */
let channels;
class FakeChannel {
    constructor(name) {
        this.name = name;
        channels.add(this);
    }
    postMessage(data) {
        for (const other of [...channels]) {
            if (other === this || other.name !== this.name) continue;
            other.arrived = other._deliver(other.arrived, structuredClone(data));
        }
    }
    async _deliver(before, data) {
        const delay = wait(random() * 3);
        await before;
        await delay;
        if (channels.has(this)) this.onmessage?.({ data });
    }
    close() {
        channels.delete(this);
    }
}

/** Web Locks for one name each, exclusive or shared alike: first come, first served */
function fakeLocks() {
    const queues = new Map();
    return {
        request(name, options, run) {
            const behind = queues.get(name) ?? [];
            queues.set(name, behind);
            if (options.ifAvailable && behind.length > 0) return Promise.resolve(run(null));
            const ahead = behind.at(-1) ?? Promise.resolve();
            const mine = ahead.then(() => run({})).finally(() => behind.splice(behind.indexOf(held), 1));
            const held = mine.catch(() => {});
            behind.push(held);
            return mine;
        },
    };
}

/** Repeatable, so a round that fails can be run again */
let seed = 1;
const random = () => (seed = (seed * 48271) % 0x7fffffff) / 0x7fffffff;

let fake;
let tabs;
const backup = { formatVersion: 1, exportedAt: 'x', stores: { settings: { k: 'backup' } } };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A tab: its own copy of every module, over the shared database */
async function openTab() {
    vi.resetModules();
    const { default: storage } = await import('./storage.js');
    const { importEverything } = await import('../utils/full-backup.js');
    storage.db = fake.db;
    storage.restoreTabs.hearMs = 30;
    storage.restoreTabs.listen();
    const tab = { storage, restore: (payload = backup) => importEverything(payload, { markUnfinished: true }) };
    tabs.push(tab);
    return tab;
}

beforeEach(() => {
    for (const level of ['warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
    channels = new Set();
    tabs = [];
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    vi.stubGlobal('navigator', { locks: fakeLocks() });
    fake = createFakeDb({ k: 'old', other: 'old' });
});
afterEach(() => {
    for (const { storage } of tabs) storage.restoreTabs.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('a backup restored in one tab, with another open', () => {
    test('the other tab stops saving the restored keys, saves the rest, and is told to reload once', async () => {
        const other = await openTab();
        const told = vi.fn();
        other.storage.restoreTabs.onRestored(told);
        void other.storage.set('k', 'queued in the other tab', 'settings');
        const mine = await openTab();
        expect((await mine.restore()).complete).toBe(true);
        await wait(10);

        expect(fake.data.get('k')).toBe('backup');
        expect(await other.storage.set('k', 'memory', 'settings', true)).toBe(false);
        await other.storage.flushAll();
        expect(fake.data.get('k')).toBe('backup');
        expect(await other.storage.set('other', 'new', 'settings', true)).toBe(true);
        expect(told).toHaveBeenCalledTimes(1);
        expect(other.storage.restoreTabs.needsReload()).toBe(true);
        expect(mine.storage.restoreTabs.needsReload()).toBe(true);
        // Asked for after it happened
        const late = vi.fn();
        other.storage.restoreTabs.onRestored(late);
        expect(late).toHaveBeenCalledTimes(1);
    });

    test('a restore this page stopped waiting for still says to reload once it has ended', async () => {
        const other = await openTab();
        const told = vi.fn();
        other.storage.restoreTabs.onRestored(told);
        const mine = await openTab();
        const restore = await mine.storage.restoreTabs.announce(['settings']);
        // Nothing heard for too long: given up on
        for (const id of [...other.storage.restoreTabs._theirs.keys()]) other.storage.restoreTabs._release(id);
        await restore.landed('settings', ['k']);
        await wait(10);
        expect(told).not.toHaveBeenCalled();
        await restore.end();
        await wait(10);
        expect(told).toHaveBeenCalledTimes(1);
    });

    test('a save at any moment of the restore, from any tab, does not end up over it', async () => {
        for (let round = 0; round < 25; round += 1) {
            seed = round + 1;
            fake.data.set('k', 'old');
            const others = [await openTab(), await openTab()];
            const mine = await openTab();
            let over = false;
            const saving = others.map(async ({ storage }, n) => {
                while (!over) {
                    const ways = [
                        () => storage.set('k', `memory ${n}`, 'settings', true),
                        () => storage.update('k', () => `memory ${n}`, 'settings'),
                        () => storage.set('k', `memory ${n}`, 'settings').catch(() => {}),
                        () => storage.flushAll(),
                    ];
                    void ways[Math.floor(random() * ways.length)]();
                    await wait(random() * 20);
                }
            });
            await wait(random() * 10);
            const result = await mine.restore();
            await wait(20);
            over = true;
            await Promise.all(saving);
            await wait(5);
            expect(result.complete).toBe(true);
            expect(fake.data.get('k'), `round ${round}`).toBe('backup');
            for (const { storage } of tabs.splice(0)) storage.restoreTabs.close();
        }
    }, 30_000);

    test('a store that lands after the restore gave up waiting is not saved over by the other tab', async () => {
        const other = await openTab();
        const mine = await openTab();
        mine.storage.writeTimeoutMs = 30;
        let land;
        const real = mine.storage.putAll.bind(mine.storage);
        vi.spyOn(mine.storage, 'putAll').mockImplementation((store, entries, options) => {
            if (entries.k !== 'backup') return real(store, entries, options);
            fake.holds.start = new Promise((resolve) => (land = resolve));
            const write = real(store, entries, options);
            fake.holds.start = null;
            return write;
        });
        expect((await mine.restore()).complete).toBe(false);
        await wait(10);
        land();
        await wait(5);
        expect(fake.data.get('k')).toBe('backup');
        expect(await other.storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
        expect(other.storage.restoreTabs.needsReload()).toBe(true);
    });

    test('one that writes nothing leaves the other tab saving, with nothing to reload for', async () => {
        const other = await openTab();
        const mine = await openTab();
        vi.spyOn(mine.storage, 'putAll').mockResolvedValue(0);
        expect((await mine.restore()).complete).toBe(false);
        await wait(10);
        expect(await other.storage.set('k', 'memory', 'settings', true)).toBe(true);
        expect(fake.data.get('k')).toBe('memory');
        expect(other.storage.isRestoreInProgress()).toBe(false);
        expect(other.storage.restoreTabs.needsReload()).toBe(false);
        expect(mine.storage.restoreTabs.needsReload()).toBe(false);
    });

    test.each([true, false])('the restoring tab closes part way (locks: %s): saving starts again', async (locks) => {
        if (!locks) vi.stubGlobal('navigator', {});
        const other = await openTab();
        const mine = await openTab();
        let closes;
        const closed = new Promise((resolve) => (closes = resolve));
        // Its lock is let go of as the page dies, and no word is sent; without locks it says so on the way out
        if (locks) void navigator.locks.request('toolasha-full-restore', {}, () => closed);
        const session = await mine.storage.restoreTabs.announce(['settings']);
        void session;
        await wait(10);
        const save = other.storage.set('k', 'memory', 'settings', true);
        await wait(10);
        expect(fake.data.get('k')).toBe('old');
        if (locks) closes();
        else mine.storage.restoreTabs.close();
        expect(await save).toBe(true);
        expect(fake.data.get('k')).toBe('memory');
        expect(other.storage.isRestoreInProgress()).toBe(false);
    });

    test.each([
        ['queued', (storage) => storage.set('k', 'memory')],
        ['waiting', (storage) => storage.set('k', 'memory', 'settings', true)],
        ['of several keys', (storage) => storage.setMany({ k: 'memory', other: 'memory' })],
        ['deleting', (storage) => storage.delete('k')],
        ['changing it', (storage) => storage.update('k', () => 'memory')],
    ])('another tab closing part way does not save its old copy over it: a save %s', async (_name, save) => {
        const other = await openTab();
        const mine = await openTab();
        const session = await mine.storage.restoreTabs.announce(['settings']);
        await wait(10);
        void save(other.storage);
        await wait(5);
        // Written, and the word of it not heard yet
        fake.data.set('k', 'backup');
        await other.storage.closeForTeardown();
        await wait(10);
        expect(fake.data.get('k')).toBe('backup');
        expect(other.storage.isRestoreInProgress()).toBe(false);
        await session.end();
    });

    test.each([
        ['dying, its lock let go of', 'lock'],
        ['closing, with word of its end', 'close'],
        ['falling silent', 'silence'],
    ])('a store written but never told of is not saved over, the restoring tab %s', async (_name, how) => {
        if (how !== 'lock') vi.stubGlobal('navigator', {});
        const other = await openTab();
        const told = vi.fn();
        other.storage.restoreTabs.onRestored(told);
        const mine = await openTab();
        let dies;
        const dead = new Promise((resolve) => (dies = resolve));
        if (how === 'lock') void navigator.locks.request('toolasha-full-restore', {}, () => dead);
        const session = await mine.storage.restoreTabs.announce(['settings']);
        await vi.waitFor(() => expect(other.storage.restoreTabs._theirs.size).toBe(1));
        const [id] = other.storage.restoreTabs._theirs.keys();
        await session.writing('settings', ['k']);
        fake.data.set('k', 'backup');
        const held = other.storage.set('k', 'memory', 'settings', true);
        void other.storage.set('other', 'memory', 'settings');
        if (how === 'lock') dies();
        else if (how === 'close') mine.storage.restoreTabs.close();
        // What its timer runs; a minute is too long to wait
        else void other.storage.restoreTabs._giveUpOn(id);
        expect(await held).toBe(false);
        await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(fake.data.get('other')).toBe('memory'));
        expect(fake.data.get('k')).toBe('backup');
        expect(other.storage.restoreTabs.needsReload()).toBe(true);
        expect(other.storage.isRestoreInProgress()).toBe(false);
    });

    test('a store written before a busy tab heard the restore begin is not saved over either', async () => {
        const other = await openTab();
        const channel = [...channels].find((c) => c === other.storage.restoreTabs._channel);
        const hear = channel.onmessage;
        const unheard = [];
        channel.onmessage = (event) => unheard.push(event);
        const mine = await openTab();
        const session = await mine.storage.restoreTabs.announce(['settings']);
        await session.writing('settings', ['k']);
        fake.data.set('k', 'backup');
        await wait(20);
        mine.storage.restoreTabs.close();
        await vi.waitFor(() => expect(unheard.at(-1)?.data.type).toBe('end'));
        for (const event of unheard) hear(event);
        expect(await other.storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
    });

    test('the word to reload comes when the restore is over, not while stores are still being written', async () => {
        const other = await openTab();
        const told = vi.fn();
        other.storage.restoreTabs.onRestored(told);
        const mine = await openTab();
        const session = await mine.storage.restoreTabs.announce(['settings', 'xpHistory']);
        session.landed('settings', ['k']);
        await wait(10);
        const late = vi.fn();
        other.storage.restoreTabs.onRestored(late);
        expect(other.storage.restoreTabs.needsReload()).toBe(true);
        expect([told.mock.calls.length, late.mock.calls.length]).toEqual([0, 0]);
        session.landed('xpHistory', ['x']);
        await session.end();
        await wait(10);
        expect([told.mock.calls.length, late.mock.calls.length]).toEqual([1, 1]);
    });

    test('a tab that hears of it only once it is done drops its queued save of a restored key, and no other', async () => {
        const busy = await openTab();
        void busy.storage.set('k', 'queued', 'settings');
        void busy.storage.set('other', 'queued', 'settings');
        const channel = [...channels].find((c) => c === busy.storage.restoreTabs._channel);
        fake.data.set('k', 'backup');
        // One after the other in the order sent, as a page coming out of a long task gets them
        for (const data of [
            { type: 'begin', id: 'r', stores: ['settings'] },
            { type: 'landed', id: 'r', store: 'settings', keys: ['k'] },
        ]) {
            channel.onmessage({ data });
            await wait(5);
        }
        expect(Object.fromEntries(fake.data)).toEqual({ k: 'backup', other: 'old' });
        channel.onmessage({ data: { type: 'end', id: 'r' } });
        await wait(5);
        expect(Object.fromEntries(fake.data)).toEqual({ k: 'backup', other: 'queued' });
    });

    /** A connection arrives, as an answered open request brings it */
    const connect = (storage) => storage._adoptConnection({ ...fake.db, close() {} });

    test('a page back from the back-forward cache lands nothing until it knows what was restored', async () => {
        const { storage } = await openTab();
        await storage.closeForTeardown();
        const held = [];
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            connect(storage);
            held.push(storage.isRestoreInProgress());
        });
        await storage.reopenAfterRestore();
        expect([...held, storage.isRestoreInProgress()]).toEqual([true, false]);
    });

    test('a connection that comes after the page gave up on it is not used before the page knows either', async () => {
        const requests = [];
        vi.stubGlobal('indexedDB', { open: () => requests[requests.push({}) - 1] });
        vi.resetModules();
        const { default: storage } = await import('./storage.js');
        storage.restoreTabs.hearMs = 30;
        tabs.push({ storage });
        const started = storage.initialize();
        requests[0].onblocked();
        requests[1].onblocked();
        expect(await started).toBe(false);
        const mine = await openTab();
        await mine.restore();
        // The tab that blocked them closes
        requests[0].result = { ...fake.db, close() {} };
        requests[0].onsuccess();
        expect(await storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
        expect(await storage.set('other', 'memory', 'settings', true)).toBe(true);
    });

    test('an open that is never answered holds no save up once another works', async () => {
        const { storage } = await openTab();
        await storage.closeForTeardown();
        vi.spyOn(storage, 'openDatabase')
            .mockImplementationOnce(() => new Promise(() => {}))
            .mockImplementation(async () => connect(storage));
        void storage.reopenAfterRestore();
        void storage.set('other', 'queued', 'settings');
        await storage._reconnect();
        await wait(50);
        expect(await storage.set('k', 'edit', 'settings', true)).toBe(true);
        await storage.flushAll();
        expect(fake.data.get('other')).toBe('queued');
        expect(storage.isRestoreInProgress()).toBe(false);
    });

    test('two connections at once do not take a restore from before the page for a new one', async () => {
        await (await openTab()).restore();
        await wait(5);
        const { storage } = await openTab();
        await storage.closeForTeardown();
        let open;
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            await new Promise((resolve) => (open = resolve));
            connect(storage);
        });
        const back = storage.reopenAfterRestore();
        const answerFirst = open;
        const reconnecting = storage._reconnect();
        await vi.waitFor(() => expect(open).not.toBe(answerFirst));
        answerFirst();
        await back;
        open();
        await reconnecting;
        await wait(50);
        expect(storage.restoreTabs.needsReload()).toBe(false);
        expect(await storage.set('k', 'edit', 'settings', true)).toBe(true);
    });

    describe.each(['running, by its lock', 'running, with no locks to ask', 'over'])(
        'one back while it is %s',
        (how) => {
            test.each([
                ['queued before', (storage) => storage.set('k', 'memory')],
                ['made at once', null],
            ])(
                'a save %s does not go over the restored value, and one of another key is kept',
                async (_name, before) => {
                    const locks = {
                        held: how.includes('lock') && !how.includes('no') ? [{ name: 'toolasha-full-restore' }] : [],
                    };
                    const real = navigator.locks;
                    const query = async () => locks;
                    vi.stubGlobal(
                        'navigator',
                        how.includes('no locks') ? {} : { locks: { request: real.request, query } }
                    );
                    const frozen = await openTab();
                    await frozen.storage.closeForTeardown();
                    void before?.(frozen.storage);
                    const mine = await openTab();
                    const session = await mine.storage.restoreTabs.announce(['settings']);
                    fake.data.set('k', 'backup');
                    session.landed('settings', ['k']);
                    if (how === 'over') await session.end();
                    vi.spyOn(frozen.storage, 'openDatabase').mockImplementation(async () => {
                        frozen.storage._adoptConnection({ ...fake.db, close() {} });
                    });
                    const back = frozen.storage.reopenAfterRestore();
                    if (!before) void frozen.storage.set('k', 'memory', 'settings', true);
                    void frozen.storage.set('other', 'memory', 'settings', true);
                    await back;
                    await wait(5);
                    expect(fake.data.get('k')).toBe('backup');
                    expect(frozen.storage.restoreTabs.needsReload()).toBe(true);
                    await session.end();
                    await wait(10);
                    expect(Object.fromEntries(fake.data)).toMatchObject({ k: 'backup', other: 'memory' });
                }
            );
        }
    );

    test.each(['before it connects', 'after it'])(
        'a tab whose first try at a connection failed does not save over a restore made %s',
        async (when) => {
            vi.resetModules();
            const { default: storage } = await import('./storage.js');
            storage.restoreTabs.hearMs = 30;
            tabs.push({ storage });
            const opening = vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
                storage._dbNulledReason = 'onblocked';
                throw new Error('IndexedDB blocked');
            });
            expect(await storage.initialize()).toBe(false);
            const mine = await openTab();
            if (when === 'before it connects') await mine.restore();
            opening.mockImplementation(async () => {
                storage._adoptConnection({ ...fake.db, close() {} });
            });
            await storage._reconnect();
            if (when === 'after it') await mine.restore();
            await wait(10);
            expect(await storage.set('k', 'memory', 'settings', true)).toBe(false);
            expect(fake.data.get('k')).toBe('backup');
            expect(await storage.set('other', 'memory', 'settings', true)).toBe(true);
        }
    );

    test('a tab opened during a restore holds its saves too', async () => {
        const mine = await openTab();
        const session = await mine.storage.restoreTabs.announce(['settings']);
        session.landed('settings', ['k']);
        const late = await openTab();
        // The answer to its question, however late a busy machine passes it on
        await vi.waitFor(() => expect(late.storage.restoreTabs.needsReload()).toBe(true));
        expect(await late.storage.set('k', 'memory', 'settings', true).then(() => fake.data.get('k'))).toBe('old');
        expect(late.storage.restoreTabs.needsReload()).toBe(true);
        await session.end();
    });

    test('a page back from the back-forward cache learns what was restored without it', async () => {
        const frozen = await openTab();
        void frozen.storage.set('k', 'memory', 'settings');
        const flush = frozen.storage.closeForTeardown();
        await flush;
        await wait(5);
        const mine = await openTab();
        await mine.restore();
        vi.spyOn(frozen.storage, 'openDatabase').mockImplementation(async () => {
            frozen.storage._adoptConnection({ ...fake.db, close() {} });
        });
        await frozen.storage.reopenAfterRestore();
        expect(await frozen.storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
        expect(frozen.storage.isRestoreInProgress()).toBe(false);
    });

    test('and of one whose end it was closed too soon to hear', async () => {
        const frozen = await openTab();
        const mine = await openTab();
        const session = await mine.storage.restoreTabs.announce(['settings']);
        fake.data.set('k', 'backup');
        session.landed('settings', ['k']);
        void session.end();
        const { now } = Date;
        vi.spyOn(Date, 'now').mockImplementation(() => now() + 1);
        void frozen.storage.closeForTeardown();
        await wait(10);
        vi.spyOn(frozen.storage, 'openDatabase').mockImplementation(async () => {
            frozen.storage._adoptConnection({ ...fake.db, close() {} });
        });
        await frozen.storage.reopenAfterRestore();
        expect(await frozen.storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
    });

    test('one whose note for frozen pages cannot be written still counts as restored', async () => {
        const mine = await openTab();
        const real = mine.storage.putAll.bind(mine.storage);
        vi.spyOn(mine.storage, 'putAll').mockImplementation(async (store, entries, options) => {
            if ('toolasha_local_lastRestore' in entries) throw new Error('storage is gone');
            return real(store, entries, options);
        });
        expect((await mine.restore()).complete).toBe(true);
    });

    test('a page that was not frozen through one saves as before', async () => {
        const mine = await openTab();
        await mine.restore();
        await wait(5);
        const next = await openTab();
        await next.storage.closeForTeardown();
        vi.spyOn(next.storage, 'openDatabase').mockImplementation(async () => {
            next.storage._adoptConnection({ ...fake.db, close() {} });
        });
        await next.storage.reopenAfterRestore();
        expect(await next.storage.set('k', 'edit', 'settings', true)).toBe(true);
    });

    /** A connection of one tab's own, with its own holds, adopted when it next opens the database */
    function ownConnection(storage) {
        const own = createFakeDb({}, { data: fake.data });
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            storage._adoptConnection({ ...own.db, close() {} });
        });
        return own;
    }

    test('a page frozen through two restores knows of both', async () => {
        const frozen = await openTab();
        await frozen.storage.closeForTeardown();
        await wait(5);
        await (await openTab()).restore();
        await (await openTab()).restore({ ...backup, stores: { settings: { other: 'backup' } } });
        ownConnection(frozen.storage);
        await frozen.storage.reopenAfterRestore();
        expect(await frozen.storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(await frozen.storage.set('other', 'memory', 'settings', true)).toBe(false);
        expect(Object.fromEntries(fake.data)).toMatchObject({ k: 'backup', other: 'backup' });
    });

    test.each(['as its first store lands', 'before its next store is noted'])(
        'a restoring tab that dies %s has left word of it for a page that was deaf',
        async (when) => {
            const atOnce = when === 'as its first store lands';
            const browser = createFakeBrowser(['settings', 'xpHistory']);
            browser.stores.get('settings').set('k', 'old');
            const open = async () => {
                const tab = await openTab();
                tab.storage.db = browser.connect().db;
                return tab;
            };
            const frozen = await open();
            // It hears nothing of this restore
            channels.delete(frozen.storage.restoreTabs._channel);
            if (atOnce) await frozen.storage.closeForTeardown();
            await wait(5);
            const mine = await open();
            const real = mine.storage.putAll.bind(mine.storage);
            let land;
            let reached;
            const atData = new Promise((resolve) => (reached = resolve));
            let landed = false;
            let dead = false;
            vi.spyOn(mine.storage, 'putAll').mockImplementation(async (store, entries, options) => {
                const noted = entries.toolasha_local_lastRestore?.keys;
                dead ||= Boolean(noted && (atOnce ? landed : noted.xpHistory));
                if (dead) return new Promise(() => {});
                if ('k' in entries) {
                    reached();
                    await new Promise((resolve) => (land = resolve));
                    landed = true;
                }
                return real(store, entries, options);
            });
            void mine.restore({ ...backup, stores: { settings: { k: 'backup' }, xpHistory: { x: 'backup' } } });
            await atData;
            await wait(5);
            // Deaf from after the store was announced, and before its data landed
            if (!atOnce) await frozen.storage.closeForTeardown();
            await wait(5);
            land();
            await vi.waitFor(() => expect(dead).toBe(true));
            channels.delete(mine.storage.restoreTabs._channel);
            vi.spyOn(frozen.storage, 'openDatabase').mockImplementation(async () => {
                frozen.storage._adoptConnection(browser.connect().db);
            });
            await frozen.storage.reopenAfterRestore();
            expect(await frozen.storage.set('k', 'memory', 'settings', true)).toBe(false);
            expect(browser.stores.get('settings').get('k')).toBe('backup');
        }
    );

    test('a catch-up that answers after the page closed again does not say the page has heard it all', async () => {
        const { storage } = await openTab();
        await storage.closeForTeardown();
        const own = ownConnection(storage);
        let answer;
        own.holds.start = new Promise((resolve) => (answer = resolve));
        void storage.reopenAfterRestore();
        // Its read of the record is out
        await wait(60);
        await storage.closeForTeardown();
        let connects;
        storage.openDatabase.mockImplementation(async () => {
            await new Promise((resolve) => (connects = resolve));
            storage._adoptConnection({ ...own.db, close() {} });
        });
        const back = storage.reopenAfterRestore();
        own.holds.start = null;
        answer();
        await wait(20);
        await (await openTab()).restore();
        connects();
        await back;
        expect(await storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
    });

    test('a page that cannot read what was restored saves nothing more, and says to reload', async () => {
        const frozen = await openTab();
        const told = vi.fn();
        frozen.storage.restoreTabs.onRestored(told);
        await frozen.storage.closeForTeardown();
        await wait(5);
        await (await openTab()).restore();
        const own = ownConnection(frozen.storage);
        own.holds.refuseReads = true;
        await frozen.storage.reopenAfterRestore();
        expect(await frozen.storage.set('k', 'memory', 'settings', true)).toBe(false);
        // Any key may have been restored, so none of them is saved
        expect(await frozen.storage.set('other', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
        expect(told).toHaveBeenCalledTimes(1);
        expect(frozen.storage.restoreTabs.needsReload()).toBe(true);
    });

    test('a page whose reads of the record never answer stops waiting, and says to reload', async () => {
        const frozen = await openTab();
        const told = vi.fn();
        frozen.storage.restoreTabs.onRestored(told);
        frozen.storage.readTimeoutMs = 30;
        await frozen.storage.closeForTeardown();
        // Every connection it opens is as stuck as the last
        const own = ownConnection(frozen.storage);
        own.holds.start = new Promise(() => {});
        void frozen.storage.reopenAfterRestore();
        await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1), { timeout: 4000 });
        await vi.waitFor(() => expect(frozen.storage.isRestoreInProgress()).toBe(false), { timeout: 4000 });
        expect(await frozen.storage.set('other', 'memory', 'settings', true)).toBe(false);
    }, 10_000);

    test('a restoring tab that dies while this one has no connection does not get its data saved over later', async () => {
        const other = await openTab();
        const told = vi.fn();
        other.storage.restoreTabs.onRestored(told);
        const mine = await openTab();
        const session = await mine.storage.restoreTabs.announce(['settings']);
        await vi.waitFor(() => expect(other.storage.restoreTabs._theirs.size).toBe(1));
        const [id] = other.storage.restoreTabs._theirs.keys();
        await session.writing('settings', ['k']);
        fake.data.set('k', 'backup');
        // The browser dropped the connection, and it does not come back while the record is asked for
        other.storage.db = null;
        other.storage._dbNulledReason = 'onclose';
        other.storage._lastReconnectFailureAt = Date.now();
        await other.storage.restoreTabs._giveUpOn(id);
        expect(told).toHaveBeenCalledTimes(1);
        // It comes back after that
        connect(other.storage);
        expect(await other.storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(fake.data.get('k')).toBe('backup');
    });

    test('a record left in the earlier shape is still read', async () => {
        const frozen = await openTab();
        await frozen.storage.closeForTeardown();
        fake.data.set('toolasha_local_lastRestore', { at: Date.now() + 1, keys: [['settings', ['k']]] });
        ownConnection(frozen.storage);
        await frozen.storage.reopenAfterRestore();
        expect(await frozen.storage.set('k', 'memory', 'settings', true)).toBe(false);
        expect(await frozen.storage.set('other', 'memory', 'settings', true)).toBe(true);
    });
});
