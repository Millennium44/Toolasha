/**
 * Saved meter sessions with two tabs of one character open: the real core/storage.js and its folds, over one
 * shared fake database.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeBrowser } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (_key, fallback) => fallback, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'A' } }));

const STORE = 'combatExport';
const INDEX = 'meterHistoryIndex_A_combat';
const bodyKey = (id) => `meterHistory_A_combat_${id}`;
const entry = (id, endedAt, extra = {}) => ({
    id,
    type: 'combat',
    startedAt: endedAt - 60_000,
    endedAt,
    seconds: 60,
    basis: 'stream',
    summary: { label: 'Zone', total: 10, perSecond: 1, players: 1 },
    ...extra,
});

let browser;

/** A tab: its own copy of the modules, over the shared database */
async function openTab() {
    vi.resetModules();
    const { default: storage } = await import('../../core/storage.js');
    const history = await import('./meter-history.js');
    const { db, holds } = browser.connect();
    storage.db = db;
    return { ...history, storage, db, holds };
}

/**
 * Stop a tab at one of its coming writes, before its transaction reads or writes anything.
 * @param {Object} tab - From {@link openTab}
 * @param {number} [skip] - Writes let through first
 * @returns {{reached: Promise<void>, release: Function}} When the write is asked for, and what lets it go
 */
function stopWrite(tab, skip = 0) {
    const open = tab.db.transaction;
    let release;
    let arrive;
    const gate = new Promise((resolve) => (release = resolve));
    const reached = new Promise((resolve) => (arrive = resolve));
    tab.db.transaction = (stores, mode) => {
        if (mode !== 'readwrite' || skip-- > 0) return open(stores, mode);
        tab.db.transaction = open;
        tab.holds.start = gate;
        const transaction = open(stores, mode);
        tab.holds.start = null;
        arrive();
        return transaction;
    };
    return { reached, release };
}

const data = () => browser.stores.get(STORE);
const listed = () =>
    data()
        .get(INDEX)
        .filter((element) => element.id)
        .map((element) => element.id);
/** Every listed session has its body, and every body is listed */
const expectWhole = () => {
    const bodies = [...data().keys()].filter((key) => key.startsWith('meterHistory_'));
    expect(bodies.sort()).toEqual(listed().map(bodyKey).sort());
};

beforeEach(() => {
    browser = createFakeBrowser([STORE, 'settings']);
});
afterEach(() => vi.restoreAllMocks());

describe('two tabs saving sessions of one character', () => {
    test('the first save of all lists the session, and the next one adds to it', async () => {
        const tab = await openTab();
        await tab.saveHistoryEntry(entry('one', 1000), 'A');
        expect(listed()).toEqual(['one']);
        await tab.saveHistoryEntry(entry('two', 2000), 'A');
        expect(listed()).toEqual(['two', 'one']);
        expect(tab.cachedHistoryIndex('combat', 'A').map((summary) => summary.id)).toEqual(['two', 'one']);
        expectWhole();
    });

    test('a star landing while the other tab saves is kept, and so is the session saved', async () => {
        const seed = await openTab();
        await seed.saveHistoryEntry(entry('one', 1000), 'A');
        const [a, b] = [await openTab(), await openTab()];
        await a.loadHistoryIndex('combat', 'A');
        await b.loadHistoryIndex('combat', 'A');

        const stop = stopWrite(b, 1);
        const saving = b.saveHistoryEntry(entry('two', 2000), 'A');
        await stop.reached;
        expect(await a.setFavourite('combat', 'one', true, 'A')).toEqual({ ok: true });
        stop.release();
        await saving;

        expect(listed()).toEqual(['two', 'one']);
        expect(data().get(INDEX)[1].favourite).toBe(true);
        expectWhole();
    });

    test('a session starred in the other tab is not dropped by the cap here', async () => {
        const seed = await openTab();
        for (let i = 0; i < seed.MAX_RECENT; i++) await seed.saveHistoryEntry(entry(`s${i}`, 1000 + i), 'A');
        const [a, b] = [await openTab(), await openTab()];
        await b.loadHistoryIndex('combat', 'A');
        await a.setFavourite('combat', 's0', true, 'A');

        await b.saveHistoryEntry(entry('new', 5000), 'A');

        expect(listed()).toContain('s0');
        expect(listed()).toContain('new');
        expect(listed()).toHaveLength(seed.MAX_RECENT + 1);
        expectWhole();
    });

    test('a session the cap drops takes its body with it, whichever tab listed it', async () => {
        const seed = await openTab();
        for (let i = 0; i < seed.MAX_RECENT; i++) await seed.saveHistoryEntry(entry(`s${i}`, 1000 + i), 'A');
        const [a, b] = [await openTab(), await openTab()];
        await b.loadHistoryIndex('combat', 'A');
        await a.saveHistoryEntry(entry('theirs', 4000), 'A');
        await b.saveHistoryEntry(entry('mine', 5000), 'A');
        expect(listed().slice(0, 2)).toEqual(['mine', 'theirs']);
        expect(listed()).toHaveLength(seed.MAX_RECENT);
        expectWhole();
    });

    test('a list write that is refused leaves the bodies of what it would have dropped', async () => {
        const tab = await openTab();
        // Only the list write is refused; what comes after it could land
        vi.spyOn(console, 'error').mockImplementation(() => (tab.holds.refuse = false));
        for (let i = 0; i < tab.MAX_RECENT; i++) await tab.saveHistoryEntry(entry(`s${i}`, 1000 + i), 'A');
        const stop = stopWrite(tab, 1);
        const saving = tab.saveHistoryEntry(entry('new', 5000), 'A');
        await stop.reached;
        tab.holds.refuse = true;
        stop.release();
        await saving;

        expect(tab.holds.refuse).toBe(false);
        expect(listed()).toContain('s0');
        expect(data().has(bodyKey('s0'))).toBe(true);
    });
});

describe('sessions deleted in one tab while the other holds them', () => {
    test('deleting everything while the other tab saves leaves only what was saved', async () => {
        const seed = await openTab();
        for (const [id, at] of [
            ['one', 1000],
            ['two', 2000],
        ])
            await seed.saveHistoryEntry(entry(id, at), 'A');
        const [a, b] = [await openTab(), await openTab()];
        await b.loadHistoryIndex('combat', 'A');

        const stop = stopWrite(b, 1);
        const saving = b.saveHistoryEntry(entry('new', 3000), 'A');
        await stop.reached;
        await a.deleteEntry('combat', 'one', 'A');
        await a.deleteEntry('combat', 'two', 'A');
        stop.release();
        await saving;

        expect(listed()).toEqual(['new']);
        expectWhole();
    });

    test('one that ended ahead of this clock stays deleted when the other tab writes or it is read again', async () => {
        const ahead = Date.now() + 60_000;
        const seed = await openTab();
        await seed.saveHistoryEntry(entry('one', 1000), 'A');
        await seed.saveHistoryEntry(entry('ahead', ahead), 'A');
        const [a, b] = [await openTab(), await openTab()];
        await b.loadHistoryIndex('combat', 'A');
        await a.deleteEntry('combat', 'ahead', 'A');

        await b.setFavourite('combat', 'one', true, 'A');
        expect(listed()).toEqual(['one']);
        expect(await a.saveHistoryEntry(entry('ahead', ahead), 'A')).toBe(null);
        expect(listed()).toEqual(['one']);
        expectWhole();
    });

    test('one the other tab reads again is not filed, and leaves no body behind', async () => {
        const seed = await openTab();
        await seed.saveHistoryEntry(entry('one', 1000), 'A');
        const [a, b] = [await openTab(), await openTab()];
        await b.loadHistoryIndex('combat', 'A');
        await a.deleteEntry('combat', 'one', 'A');
        expect(await b.saveHistoryEntry(entry('one', 1000, { seconds: 90 }), 'A')).toBe(null);
        expect(listed()).toEqual([]);
        expectWhole();
    });
});

test('a fuller reading replaces one stamped by a device whose clock is ahead', async () => {
    const seed = await openTab();
    await seed.saveHistoryEntry(entry('one', 1000), 'A');
    const ahead = Date.now() + 60_000;
    data().set(INDEX, [{ ...data().get(INDEX)[0], savedAt: ahead }]);
    data().set(bodyKey('one'), { ...data().get(bodyKey('one')), savedAt: ahead });
    const tab = await openTab();
    await tab.saveHistoryEntry(entry('one', 1500, { seconds: 90 }), 'A');
    expect(data().get(INDEX)[0].seconds).toBe(90);
    expect(data().get(bodyKey('one')).seconds).toBe(90);
});

test('unstarring and renaming a session edited by a device whose clock is ahead take, and survive a reload', async () => {
    const first = await openTab();
    await first.saveHistoryEntry(entry('one', 1000), 'A');
    const ahead = Date.now() + 3_600_000;
    data().set(
        INDEX,
        data()
            .get(INDEX)
            .map((element) =>
                element.id === 'one'
                    ? { ...element, favourite: true, favouriteAt: ahead, name: 'Theirs', nameAt: ahead }
                    : element
            )
    );
    const tab = await openTab();
    expect(await tab.setFavourite('combat', 'one', false, 'A')).toEqual({ ok: true });
    expect(await tab.renameEntry('combat', 'one', 'Mine', 'A')).toEqual({ ok: true });
    const stored = data()
        .get(INDEX)
        .find((element) => element.id === 'one');
    expect(stored).toMatchObject({ favourite: false, name: 'Mine' });
    // A second edit on top of the first takes as well
    await tab.renameEntry('combat', 'one', '', 'A');
    const reloaded = await openTab();
    const [summary] = await reloaded.loadHistoryIndex('combat', 'A');
    expect(summary).toMatchObject({ favourite: false, name: null });
});
