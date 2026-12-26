/**
 * Settings history over the real settings schema, settings storage, config and storage, on a fake IndexedDB.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';
import { UPSTREAM_SETTING_IDS } from '../__fixtures__/upstream-setting-ids.js';

const session = vi.hoisted(() => ({ id: 'alice' }));
vi.mock('./data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => session.id,
        getCurrentCharacterName: () => session.id,
        on: () => {},
        off: () => {},
    },
}));

const { default: storage } = await import('./storage.js');
const { default: settingsStorage } = await import('./settings-storage.js');
const { default: config } = await import('./config.js');
const { default: settingsHistory, MAX_BEFORE, MAX_DAYS, valuesOf } = await import('./settings-history.js');
const { getAllSettingIds } = await import('./settings-schema.js');
const { payloadCarriesKey } = await import('../features/sync/sync-payload.js');
const { exportEverythingJSON, importEverything } = await import('../utils/full-backup.js');

const MAP = 'script_settingsMap_alice';
const SHARED = 'script_settingsMap_shared';
const HISTORY = 'toolasha_local_settingsHistory_alice';

let data;
let holds;

const flush = async (ms = 5000) => {
    await vi.advanceTimersByTimeAsync(ms);
};
const record = () => data.get(HISTORY);
const days = () => (record()?.days ?? []).map((copy) => copy.day);
const at = (day, time = '09:12') => vi.setSystemTime(new Date(`${day}T${time}:00`));

const run = async (work) => {
    await flush();
    return work;
};

/** A page load: nothing in hand, then the settings are read */
async function load() {
    config.clearSettingsCache();
    const loading = config.loadSettings();
    await flush();
    await loading;
    await settingsHistory.settled();
    await flush();
}

/** What our own save leaves: every setting of the schema */
async function storeFullMap() {
    const map = await settingsStorage.loadSettings();
    data.set(MAP, structuredClone(map));
}

/** The original script's rewrite: its ids alone, with the locale stamp it adds */
function originalRewrites() {
    const map = data.get(MAP);
    const reduced = {};
    for (const id of UPSTREAM_SETTING_IDS) if (map[id]) reduced[id] = structuredClone(map[id]);
    reduced.combatStatsChatMessage = { ...reduced.combatStatsChatMessage, frozenLocale: 'en' };
    data.set(MAP, reduced);
    return Object.keys(map).filter((id) => !reduced[id]);
}

/** Change a stored switch the way another day's use would */
function flip(id) {
    const map = data.get(MAP);
    data.set(MAP, { ...map, [id]: { ...map[id], isTrue: !map[id].isTrue } });
}

beforeEach(async () => {
    vi.useFakeTimers();
    // Node's real Web Locks are shared by every test worker, and are not granted on fake time
    vi.spyOn(globalThis.navigator, 'locks', 'get').mockReturnValue(undefined);
    at('2026-12-01');
    session.id = 'alice';
    settingsStorage.setCharacterId('alice', 'alice');
    settingsHistory._notedDay.clear();
    const fake = createFakeDb({});
    data = fake.data;
    holds = fake.holds;
    storage.db = fake.db;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filling = storeFullMap();
    await flush();
    await filling;
});

afterEach(async () => {
    config.clearSettingsCache();
    vi.clearAllTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage.db = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the daily copy', () => {
    test('is made at the first load of a day, holding every value and no credentials', async () => {
        data.set(SHARED, { sync_token: { id: 'sync_token', type: 'password', value: 'ghp_SECRET' } });
        await load();
        expect(days()).toEqual(['2026-12-01']);
        const { values } = record().days[0];
        expect(Object.keys(values).length).toBeGreaterThan(600);
        expect(values.actionBar_showRecycleTime).toBe(config.getSetting('actionBar_showRecycleTime'));
        expect(values).not.toHaveProperty('sync_token');
        expect(values).not.toHaveProperty('sync_passphrase');
        expect(JSON.stringify(record())).not.toContain('ghp_SECRET');
    });

    test('is not replaced by a later load the same day, whatever changed since', async () => {
        await load();
        const first = structuredClone(record().days[0]);
        flip('actionBar_showRecycleTime');
        at('2026-12-01', '18:00');
        await load();
        expect(record().days).toEqual([first]);
    });

    test('is made once when two tabs load at the same moment', async () => {
        const map = await (async () => {
            const loading = settingsStorage.loadSettings();
            await flush();
            return loading;
        })();
        const ids = Object.keys(map);
        settingsHistory.noteLoad('alice', map, ids);
        const first = settingsHistory.settled();
        settingsHistory.noteLoad('alice', map, ids);
        await flush();
        await Promise.all([first, settingsHistory.settled()]);
        expect(days()).toEqual(['2026-12-01']);
    });

    test('on a day with no change only moves the date the last copy still holds', async () => {
        await load();
        at('2026-12-02');
        await load();
        at('2026-12-03');
        await load();
        expect(days()).toEqual(['2026-12-01']);
        expect(record().days[0].heldDay).toBe('2026-12-03');
    });

    test('keeps the newest seven days that differ', async () => {
        for (let day = 1; day <= 9; day++) {
            at(`2026-12-0${day}`);
            flip('actionBar_showRecycleTime');
            await load();
        }
        expect(days()).toHaveLength(MAX_DAYS);
        expect(days()[0]).toBe('2026-12-03');
        expect(days().at(-1)).toBe('2026-12-09');
    });

    test('a clock set forward for a day does not make later copies the oldest', async () => {
        for (const day of ['2026-12-01', '2027-06-01', '2026-12-02', '2026-12-03']) {
            at(day);
            flip('actionBar_showRecycleTime');
            await load();
        }
        expect(days()).toEqual(['2026-12-01', '2027-06-01', '2026-12-02', '2026-12-03']);
    });

    test('a clock set back onto a day that has a copy leaves it alone', async () => {
        await load();
        const first = structuredClone(record().days[0]);
        at('2026-12-02');
        flip('actionBar_showRecycleTime');
        await load();
        at('2026-12-01', '20:00');
        flip('actionBar_showRecycleTime');
        await load();
        expect(record().days[0]).toEqual(first);
        expect(days()).toEqual(['2026-12-01', '2026-12-02']);
    });

    test('a page left open past midnight keeps what it had before the first change', async () => {
        await load();
        const before = config.getSetting('actionBar_showRecycleTime');
        at('2026-12-02', '00:30');
        config.setSetting('actionBar_showProfit', !config.getSetting('actionBar_showProfit'));
        await flush();
        // The first change of the day is in no copy; the one before it holds the state at midnight
        expect(record().days[0].heldDay).toBe('2026-12-02');
        config.setSetting('actionBar_showRecycleTime', !before);
        await flush();
        expect(record().days.at(-1).values.actionBar_showRecycleTime).toBe(before);
    });
});

describe('what never becomes a copy', () => {
    test('settings that could not be read', async () => {
        await load();
        const kept = structuredClone(record());
        at('2026-12-02');
        holds.refuseReads = true;
        await load();
        holds.refuseReads = false;
        expect(record()).toEqual(kept);
    });

    test('device-wide settings that could not be read', async () => {
        const tryGet = storage.tryGet.bind(storage);
        vi.spyOn(storage, 'tryGet').mockImplementation((key, ...rest) =>
            key === SHARED ? Promise.resolve(null) : tryGet(key, ...rest)
        );
        await load();
        expect(record()).toBeUndefined();
    });

    test('the defaults of a character with nothing stored', async () => {
        data.delete(MAP);
        await load();
        expect(record()).toBeUndefined();
    });

    test('a stored map that is not one', async () => {
        data.set(MAP, '{"broken');
        await load();
        expect(record()).toBeUndefined();
    });
});

describe('the record', () => {
    test('one a newer version wrote is left alone', async () => {
        data.set(HISTORY, { v: 2, something: 'else' });
        await load();
        expect(record()).toEqual({ v: 2, something: 'else' });
        const reading = settingsHistory.read('alice');
        await flush();
        expect((await reading).readable).toBe(false);
    });

    test('garbage in its place reads as empty and the next load starts again', async () => {
        data.set(HISTORY, ['nonsense']);
        await load();
        expect(days()).toEqual(['2026-12-01']);
    });

    test('a history that cannot be read is told apart from an empty one', async () => {
        holds.refuseReads = true;
        const reading = settingsHistory.read('alice');
        await flush(60_000);
        expect(await reading).toEqual({ readable: false, days: [], before: [] });
    });

    test('a load is not held up or failed by a write that fails', async () => {
        holds.refuse = true;
        await load();
        expect(config.isSettingsReloading()).toBe(false);
        expect(record()).toBeUndefined();
        holds.refuse = false;
        await load();
        expect(days()).toEqual(['2026-12-01']);
    });

    test('stays out of sync, a settings export and a backup, and restoring that backup leaves it alone', async () => {
        await load();
        const kept = structuredClone(record());
        const run = async (work) => {
            await flush(60_000);
            return work;
        };
        expect(payloadCarriesKey('settings', HISTORY)).toBe(false);
        expect(await run(settingsStorage.exportSettings())).not.toContain('settingsHistory');
        const backup = await run(exportEverythingJSON());
        expect(backup).toContain(MAP);
        expect(backup).not.toContain('settingsHistory');
        await run(importEverything(JSON.parse(backup)));
        expect(record()).toEqual(kept);
        // A restore refuses later writes until the page reloads
        storage._restorePendingKeys.clear();
        storage._restorePendingStores.clear();
    });

    test('a copy of a full map is about 22 KB, so ten stay well under the size a store minds', async () => {
        await load();
        expect(JSON.stringify(record().days[0]).length).toBeLessThan(30_000);
    });
});

describe('copies before a change', () => {
    const save = async (kind, values, options) => {
        return run(settingsHistory.saveBefore('alice', kind, values, options));
    };

    const commit = (token, options) => run(settingsHistory.commitBefore('alice', token, options));
    const kinds = () => record().before.map((copy) => [copy.kind, copy.values.a]);

    test('are kept beside the days and never push a day out', async () => {
        await load();
        for (let a = 1; a <= 7; a++) await commit(await save('import', { a }), { after: { a: a + 100 } });
        expect(kinds().map(([, a]) => a)).toEqual([3, 4, 5, 6, 7]);
        expect(record().before).toHaveLength(MAX_BEFORE);
        expect(days()).toEqual(['2026-12-01']);
    });

    test('a second reset or import in a row does not take the place of the state before the first', async () => {
        for (const kind of ['reset', 'import']) {
            data.delete(HISTORY);
            // Seven in a row, each from what the one before it left
            for (let a = 0; a < 7; a++) await commit(await save(kind, { a }), { after: { a: a + 1 } });
            expect(kinds()[0]).toEqual([kind, 0]);
            // What the later ones left is counted on its own
            expect(kinds().map(([, a]) => a)).toEqual([0, 2, 3, 4, 5, 6]);
        }
    });

    test('five states of the player’s own stay, however many times one is replaced again untouched', async () => {
        for (let a = 1; a <= 5; a++) await commit(await save('reset', { a }), { after: { a: a + 100 } });
        for (let a = 105; a < 109; a++) await commit(await save('import', { a }), { after: { a: a + 1 } });
        expect(kinds().map(([, a]) => a)).toEqual([1, 2, 3, 4, 5, 105, 106, 107, 108]);
    });

    test('with a full list, going back to the oldest and then Reset keeps the settings gone back to', async () => {
        for (let a = 1; a <= 5; a++) await commit(await save('import', { a }), { after: { a: a + 100 } });
        const oldest = record().before[0];
        await commit(await save('restore', { a: 50 }), { after: { a: 1 }, returnedTo: oldest.at });
        expect(kinds().map(([, a]) => a)).toContain(1);
        const again = await save('reset', { a: 1 });
        await commit(again);
        expect(again.at).toBe(oldest.at);
        // Held already, and now the last to go
        expect(kinds().map(([, a]) => a)).toEqual([3, 4, 5, 50, 1]);
        for (let a = 6; a <= 9; a++) await commit(await save('import', { a }), { after: { a: a + 100 } });
        expect(kinds().map(([, a]) => a)).toEqual([1, 6, 7, 8, 9]);
    });

    test.each(['import', 'pull'])(
        'with a full list, %s and then Reset keeps what the first one brought',
        async (kind) => {
            for (let a = 1; a <= 5; a++) await commit(await save('restore', { a }), { after: { a: a + 100 } });
            await commit(await save(kind, { a: 6 }), { after: { a: 77 } });
            await commit(await save('reset', { a: 77 }), { after: { a: 0 } });
            expect(kinds().map(([, a]) => a)).toContain(77);
            // Nor is it the first to go at the next change
            await commit(await save('import', { a: 8 }), { after: { a: 9 } });
            expect(kinds().map(([, a]) => a)).toEqual([3, 4, 5, 6, 77, 8]);
        }
    );

    test('of those holding what a change left, one a day copy holds too goes first', async () => {
        const day = { at: 1, day: '2026-11-01', values: { a: 3 }, unset: [] };
        data.set(HISTORY, { v: 1, days: [day], before: [] });
        for (let a = 0; a < 7; a++) await commit(await save('import', { a }), { after: { a: a + 1 } });
        expect(kinds().map(([, a]) => a)).toEqual([0, 1, 2, 4, 5, 6]);
    });

    test('settings held already count as kept when the record cannot be written', async () => {
        for (const a of [1, 2]) await commit(await save('import', { a }), { after: { a: a + 100 } });
        holds.refuse = true;
        expect(await save('reset', { a: 1 })).toMatchObject({ reused: true });
        holds.refuse = false;
        expect(kinds().map(([, a]) => a)).toEqual([1, 2]);
    });

    test('one is taken out only when what it holds was read and is still stored', async () => {
        const settle = async (now, options) => {
            data.delete(HISTORY);
            await run(settingsHistory.settleBefore('alice', await save('copy', { a: 1 }), now, options));
            return record().before.length;
        };
        expect(await settle({ a: 1 })).toBe(0);
        expect(await settle({ a: 2 })).toBe(1);
        expect(await settle(null)).toBe(1);
        expect(await settle({ a: 1 }, { unsure: true })).toBe(1);
    });

    test('what a reset or an import left is learned from the load after it', async () => {
        await load();
        await commit(await save('reset', { a: 0 }));
        expect(record().before[0]).toHaveProperty('settle', true);
        await load();
        const loaded = record().days[0].values;
        await save('reset', loaded);
        expect(record().before[0]).not.toHaveProperty('settle');
        expect(record().before[1].left).toBe(true);
    });

    test('a change by hand between two returns is kept too', async () => {
        await commit(await save('restore', { a: 1 }), { after: { a: 2 } });
        await commit(await save('restore', { a: 9 }), { after: { a: 2 } });
        expect(kinds()).toEqual([
            ['restore', 1],
            ['restore', 9],
        ]);
    });

    test('one whose change never ran is taken out, and takes no other with it', async () => {
        for (let a = 1; a <= 5; a++) await commit(await save('restore', { a }), { after: { a: a + 100 } });
        const kept = structuredClone(record().before);
        await run(settingsHistory.settleBefore('alice', await save('restore', { a: 50 }), { a: 50 }));
        expect(record().before).toEqual(kept);
        // Reused, so there is nothing of this change to take out
        const again = await save('restore', { a: 3 });
        expect(again.reused).toBe(true);
        await run(settingsHistory.settleBefore('alice', again, { a: 3 }));
        expect(kinds().map(([, a]) => a)).toEqual([1, 2, 4, 5, 3]);
    });

    test('say so when they could not be kept', async () => {
        holds.refuse = true;
        expect(await save('restore', { a: 1 })).toBeNull();
    });
});

describe('the original script rewrote the stored settings', () => {
    /** Ours loaded on the 1st with choices of its own, then the original ran */
    async function rewritten() {
        for (const id of getAllSettingIds()) {
            const entry = data.get(MAP)[id];
            if (entry?.type === 'checkbox' && !UPSTREAM_SETTING_IDS.includes(id) && id !== 'ironCow_enabled') flip(id);
        }
        await load();
        const full = structuredClone(record().days[0]);
        return { full, dropped: originalRewrites() };
    }

    test('the same day, the good copy stays and is what the notice points at', async () => {
        const { full, dropped } = await rewritten();
        expect(dropped.length).toBeGreaterThan(300);
        const heard = [];
        const stop = settingsHistory.onLoss((id, loss) => heard.push([id, loss]));
        await load();
        stop();
        expect(record().days).toEqual([full]);
        expect(heard).toHaveLength(1);
        expect(heard[0][0]).toBe('alice');
        expect(heard[0][1].copyAt).toBe(full.at);
        expect(heard[0][1].count).toBeGreaterThan(20);
        for (const id of dropped) if (Object.hasOwn(full.values, id)) expect(full.values).toHaveProperty(id);
    });

    test('on later days takes one slot, however many days go by', async () => {
        const { full } = await rewritten();
        for (const day of ['2026-12-02', '2026-12-03', '2026-12-04']) {
            at(day);
            await load();
        }
        expect(days()).toEqual(['2026-12-01', '2026-12-02']);
        expect(record().days[0]).toEqual(full);
        expect(record().days[1].heldDay).toBe('2026-12-04');
    });

    test('is claimed by one tab only, and not said again on the next load', async () => {
        await rewritten();
        await load();
        const { loss } = record();
        const claims = [settingsHistory.claimLoss('alice', loss), settingsHistory.claimLoss('alice', loss)];
        await flush();
        expect((await Promise.all(claims)).sort()).toEqual([false, true]);
        const heard = [];
        const stop = settingsHistory.onLoss((...args) => heard.push(args), 'alice');
        await load();
        stop();
        expect(heard).toEqual([]);
    });

    test('is said again when it happens again after the settings were stored whole', async () => {
        await rewritten();
        const whole = structuredClone(data.get(MAP));
        at('2026-12-02');
        await load();
        const claiming = settingsHistory.claimLoss('alice', record().loss);
        await flush();
        await claiming;
        const filled = await (async () => {
            const loading = settingsStorage.loadSettings();
            await flush();
            return loading;
        })();
        data.set(MAP, { ...structuredClone(filled), ...whole });
        await load();
        expect(record().loss.open).toBe(false);
        originalRewrites();
        at('2026-12-02', '20:00');
        await load();
        expect(record().loss).toMatchObject({ open: true, shown: false });
    });

    test('a few settings gone, as after an update, are no loss', async () => {
        await load();
        const map = data.get(MAP);
        const own = Object.keys(map).filter((id) => !UPSTREAM_SETTING_IDS.includes(id));
        for (const id of own.slice(0, 10)) delete map[id];
        await load();
        expect(record().loss).toBeUndefined();
    });

    test('a map this script replaced whole, such as an older file, is not blamed on another', async () => {
        await rewritten();
        await run(settingsHistory.commitBefore('alice', null, { replaced: true }));
        const heard = [];
        const stop = settingsHistory.onLoss((...args) => heard.push(args));
        await load();
        stop();
        expect(heard).toEqual([]);
        expect(record()).not.toHaveProperty('replaced');
        expect(record().guard).toBeUndefined();
    });

    /** Ten more days that all differ, after the notice */
    const tenDays = async () => {
        for (let day = 2; day <= 11; day++) {
            at(`2026-12-${String(day).padStart(2, '0')}`);
            flip('actionBar_showRecycleTime');
            await load();
        }
    };

    test('the copy the notice points at stays past seven differing days, until the notice is closed', async () => {
        const { full } = await rewritten();
        await tenDays();
        expect(record().days[0]).toEqual(full);
        expect(days()).toHaveLength(MAX_DAYS + 1);
        await run(settingsHistory.dismissLoss('alice', record().loss));
        at('2026-12-12');
        flip('actionBar_showRecycleTime');
        await load();
        expect(days()).toHaveLength(MAX_DAYS);
        expect(days()[0]).toBe('2026-12-06');
    });

    test('or until the player went back to it', async () => {
        const { full } = await rewritten();
        await tenDays();
        await run(settingsHistory.commitBefore('alice', null, { returnedTo: full.at }));
        // A return stores every setting again
        data.set(MAP, structuredClone(await run(settingsStorage.loadSettings())));
        at('2026-12-12');
        flip('actionBar_showRecycleTime');
        await load();
        expect(days()).toHaveLength(MAX_DAYS);
    });

    test('a copy from another character that did not run does not hide a later loss', async () => {
        await rewritten();
        const map = structuredClone(data.get(MAP));
        await load();
        await run(settingsHistory.claimLoss('alice', record().loss));
        // Whole again, then a copy from a character with nothing stored
        const whole = await run(settingsStorage.loadSettings());
        data.set(MAP, structuredClone(whole));
        await load();
        expect((await run(config.copySettingsFromCharacter('nobody', []))).success).toBe(false);
        expect(record()).not.toHaveProperty('replaced');
        expect(record().before).toEqual([]);
        data.set(MAP, map);
        await load();
        expect(record().loss).toMatchObject({ open: true });
    });
});

describe('what another tab changed since this page loaded', () => {
    const ID = 'actionBar_showRecycleTime';

    test('is in the copy made at the first change after midnight', async () => {
        await load();
        const was = config.getSetting(ID);
        flip(ID);
        at('2026-12-02', '00:30');
        config.setSetting('actionBar_showProfit', !config.getSetting('actionBar_showProfit'));
        await flush();
        expect(record().days.at(-1)).toMatchObject({ day: '2026-12-02', values: { [ID]: !was } });
        // And this page's own first change is not
        expect(record().days.at(-1).values.actionBar_showProfit).toBe(record().days[0].values.actionBar_showProfit);
    });

    test('is in what a before-copy is made from, with this page’s unsaved change over it', async () => {
        await load();
        const was = config.getSetting(ID);
        flip(ID);
        holds.refuse = true;
        config.setSetting('actionBar_showProfit', !config.getSetting('actionBar_showProfit'));
        const now = await run(config.readStoredSettings());
        holds.refuse = false;
        expect(now.map[ID].isTrue).toBe(!was);
        expect(now.map.actionBar_showProfit.isTrue).toBe(config.getSetting('actionBar_showProfit'));
    });

    test('settings that cannot be read make no midnight copy', async () => {
        await load();
        at('2026-12-02', '00:30');
        holds.refuseReads = true;
        config.setSetting(ID, !config.getSetting(ID));
        await flush();
        holds.refuseReads = false;
        expect(days()).toEqual(['2026-12-01']);
        expect(record().days[0]).not.toHaveProperty('heldDay');
    });
});

test('copying from another character keeps the settings it replaces, of the character receiving them', async () => {
    await load();
    const mine = valuesOf((id) => config.getSettingEntry(id));
    const other = structuredClone(data.get(MAP));
    other.actionBar_showRecycleTime.isTrue = !other.actionBar_showRecycleTime.isTrue;
    data.set('script_settingsMap_bob', other);
    expect((await run(config.copySettingsFromCharacter('bob', []))).success).toBe(true);
    expect(record().before).toHaveLength(1);
    expect(record().before[0]).toMatchObject({ kind: 'copy', values: mine });
    expect(data.has('toolasha_local_settingsHistory_bob')).toBe(false);

    vi.spyOn(settingsHistory, 'saveBefore').mockResolvedValue(null);
    const untouched = structuredClone(data.get(MAP));
    expect(await run(config.copySettingsFromCharacter('bob', []))).toMatchObject({ success: false, notKept: true });
    expect(data.get(MAP)).toEqual(untouched);
});

/**
 * Make the write of one settings map slower than storage waits for: reported as failed, it lands all the same.
 * @param {string} key - The map
 * @param {'start'|'answer'} hold - `start`: it lands once released; `answer`: it lands at once, unreported
 * @returns {() => void} Release it
 */
function outlast(key, hold) {
    const setMany = storage.setMany.bind(storage);
    let release;
    vi.spyOn(storage, 'setMany').mockImplementation(async (entries, ...rest) => {
        if (!(key in entries)) return setMany(entries, ...rest);
        holds[hold] = new Promise((resolve) => (release = resolve));
        const written = await setMany(entries, ...rest);
        holds[hold] = null;
        return written;
    });
    return () => release();
}

describe.each([
    ['before the stored settings are read again', 'answer'],
    ['after that', 'start'],
])('a write reported as failed that lands %s', (_when, hold) => {
    const ID = 'actionBar_showRecycleTime';
    const BOB = 'script_settingsMap_bob';
    const outcome = async (work) => {
        await flush(120_000);
        const result = await work;
        return result;
    };

    test('leaves the copy when copying from another character', async () => {
        await load();
        const mine = config.getSetting(ID);
        data.set(BOB, structuredClone({ ...data.get(MAP), [ID]: { ...data.get(MAP)[ID], isTrue: !mine } }));
        const release = outlast(MAP, hold);
        expect((await outcome(config.copySettingsFromCharacter('bob', []))).success).toBe(false);
        expect(data.get(MAP)[ID].isTrue).toBe(hold === 'start' ? mine : !mine);
        release();
        await flush();
        expect(data.get(MAP)[ID].isTrue).toBe(!mine);
        expect(record().before).toHaveLength(1);
        expect(record().before[0]).toMatchObject({ kind: 'copy', values: { [ID]: mine } });
    });

    test('leaves the copy when copying to another character', async () => {
        await load();
        const mine = config.getSetting(ID);
        data.set(BOB, structuredClone({ ...data.get(MAP), [ID]: { ...data.get(MAP)[ID], isTrue: !mine } }));
        await run(settingsStorage.addToKnownCharacters('bob', 'bob'));
        const release = outlast(BOB, hold);
        expect((await outcome(config.syncSettingsToAllCharacters(['bob'], []))).count).toBe(0);
        release();
        await flush();
        expect(data.get(BOB)[ID].isTrue).toBe(mine);
        expect(data.get('toolasha_local_settingsHistory_bob').before[0].values[ID]).toBe(!mine);
    });
});

test('copying from a character with nothing to copy leaves no copy', async () => {
    await load();
    expect((await run(config.copySettingsFromCharacter('nobody', []))).success).toBe(false);
    expect(record().before).toEqual([]);
});

describe('copying settings to other characters', () => {
    const ID = 'actionBar_showRecycleTime';
    const keyOf = (id) => `script_settingsMap_${id}`;
    const historyOf = (id) => data.get(`toolasha_local_settingsHistory_${id}`);
    const seed = (id, isTrue) => {
        const map = structuredClone(data.get(MAP));
        map[ID].isTrue = isTrue;
        data.set(keyOf(id), map);
    };
    let mine;

    beforeEach(async () => {
        await load();
        mine = config.getSetting(ID);
        for (const id of ['bob', 'cat', 'dan']) {
            seed(id, !mine);
            await run(settingsStorage.addToKnownCharacters(id, id));
        }
    });

    test('three receive them and one write fails: the two written keep a copy, the third keeps none', async () => {
        const setMany = storage.setMany.bind(storage);
        vi.spyOn(storage, 'setMany').mockImplementation((entries, ...rest) =>
            keyOf('cat') in entries ? Promise.resolve(false) : setMany(entries, ...rest)
        );
        const result = await run(config.syncSettingsToAllCharacters(['bob', 'cat', 'dan'], []));
        expect(result).toEqual({ success: true, count: 2 });
        for (const id of ['bob', 'dan']) {
            expect(data.get(keyOf(id))[ID].isTrue).toBe(mine);
            expect(historyOf(id).before).toHaveLength(1);
            expect(historyOf(id).before[0]).toMatchObject({ kind: 'copy', settle: true, values: { [ID]: !mine } });
        }
        expect(data.get(keyOf('cat'))[ID].isTrue).toBe(!mine);
        expect(historyOf('cat').before).toEqual([]);
        expect(historyOf('cat')).not.toHaveProperty('replaced');
        // The one copied from is not touched
        expect(record().before).toEqual([]);
    });

    test('a write that landed though it was reported as failed keeps its copy', async () => {
        const setMany = storage.setMany.bind(storage);
        vi.spyOn(storage, 'setMany').mockImplementation(async (entries, ...rest) => {
            const written = await setMany(entries, ...rest);
            return keyOf('cat') in entries ? false : written;
        });
        expect((await run(config.syncSettingsToAllCharacters(['cat'], []))).count).toBe(0);
        expect(historyOf('cat').before[0].values[ID]).toBe(!mine);
    });

    test('one that already had the same settings keeps no copy', async () => {
        seed('bob', mine);
        expect((await run(config.syncSettingsToAllCharacters(['bob', 'dan'], []))).count).toBe(2);
        expect(historyOf('bob').before).toEqual([]);
        expect(historyOf('dan').before).toHaveLength(1);
    });

    test('a copy that cannot be kept is asked about before anything is written, and no leaves all as they were', async () => {
        const saveBefore = settingsHistory.saveBefore.bind(settingsHistory);
        vi.spyOn(settingsHistory, 'saveBefore').mockImplementation((id, ...rest) =>
            id === 'cat' ? Promise.resolve(null) : saveBefore(id, ...rest)
        );
        const goOnWithout = vi.fn(async () => false);
        const copy = (options) => run(config.syncSettingsToAllCharacters(['bob', 'cat', 'dan'], [], options));
        expect(await copy({ goOnWithout })).toMatchObject({ success: false, cancelled: true });
        expect(goOnWithout).toHaveBeenCalledWith(['cat']);
        expect((await copy()).success).toBe(false);
        for (const id of ['bob', 'cat', 'dan']) expect(data.get(keyOf(id))[ID].isTrue).toBe(!mine);
        expect(historyOf('bob').before).toEqual([]);

        goOnWithout.mockResolvedValue(true);
        expect(await copy({ goOnWithout })).toEqual({ success: true, count: 3 });
        expect(historyOf('dan').before).toHaveLength(1);
    });

    test('a character switch while the copies are made copies nothing', async () => {
        const saveBefore = settingsHistory.saveBefore.bind(settingsHistory);
        vi.spyOn(settingsHistory, 'saveBefore').mockImplementation(async (...args) => {
            const token = await saveBefore(...args);
            session.id = 'cat';
            return token;
        });
        expect((await run(config.syncSettingsToAllCharacters(['bob'], []))).success).toBe(false);
        expect(data.get(keyOf('bob'))[ID].isTrue).toBe(!mine);
        expect(historyOf('bob').before).toEqual([]);
    });
});

test('valuesOf copies objects, so a later change to the map does not reach a copy', () => {
    const entry = { type: 'enhanceGear', value: { enabled: true, level: 5 } };
    const values = valuesOf((id) => (id.startsWith('enhanceSim_') ? entry : undefined));
    entry.value.level = 9;
    const gear = Object.values(values).find((value) => value && typeof value === 'object');
    expect(gear.level).toBe(5);
});
