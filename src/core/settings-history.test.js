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
const { default: settingsHistory, MAX_DAYS, valuesOf } = await import('./settings-history.js');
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
        const saving = settingsHistory.saveBefore('alice', kind, values, options);
        await flush();
        return saving;
    };

    test('are kept beside the days, one for each kind, and never push a day out', async () => {
        await load();
        expect(await save('import', { a: 1 })).toBe(true);
        expect(await save('reset', { a: 2 })).toBe(true);
        expect(await save('import', { a: 3 })).toBe(true);
        expect(record().before.import.values).toEqual({ a: 3 });
        expect(record().before.reset.values).toEqual({ a: 2 });
        expect(days()).toEqual(['2026-12-01']);
    });

    test('trying several days in a row still leads back to the start', async () => {
        await save('restore', { a: 1 }, { after: { a: 2 } });
        await save('restore', { a: 2 }, { after: { a: 3 } });
        expect(record().before.restore.values).toEqual({ a: 1 });
        // Changed by hand since: that state is the one to keep
        await save('restore', { a: 9 }, { after: { a: 2 } });
        expect(record().before.restore.values).toEqual({ a: 9 });
    });

    test('say so when they could not be kept', async () => {
        holds.refuse = true;
        expect(await save('restore', { a: 1 })).toBe(false);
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
        const noting = settingsHistory.noteReplaced('alice');
        await flush();
        await noting;
        const heard = [];
        const stop = settingsHistory.onLoss((...args) => heard.push(args));
        await load();
        stop();
        expect(heard).toEqual([]);
        expect(record()).not.toHaveProperty('replaced');
    });
});

test('valuesOf copies objects, so a later change to the map does not reach a copy', () => {
    const entry = { type: 'enhanceGear', value: { enabled: true, level: 5 } };
    const values = valuesOf((id) => (id.startsWith('enhanceSim_') ? entry : undefined));
    entry.value.level = 9;
    const gear = Object.values(values).find((value) => value && typeof value === 'object');
    expect(gear.level).toBe(5);
});
