/**
 * @vitest-environment happy-dom
 *
 * Settings history from its button to the stored settings, over the real schema, config, settings storage, panel and
 * storage, on a fake IndexedDB.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';
import { UPSTREAM_SETTING_IDS } from '../../__fixtures__/upstream-setting-ids.js';

const session = vi.hoisted(() => ({ id: 'alice', listeners: new Map() }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => session.id,
        getCurrentCharacterName: () => session.id,
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => null,
        on: (event, callback) => {
            if (!session.listeners.has(event)) session.listeners.set(event, new Set());
            session.listeners.get(event).add(callback);
        },
        off: (event, callback) => session.listeners.get(event)?.delete(callback),
    },
}));
const toasts = vi.hoisted(() => []);
vi.mock('../../utils/toast.js', async (importOriginal) => ({
    ...(await importOriginal()),
    showToast: (message, options = {}) => {
        toasts.push({ message, options });
        return () => {};
    },
}));

const { default: storage } = await import('../../core/storage.js');
const { default: settingsStorage } = await import('../../core/settings-storage.js');
const { default: config } = await import('../../core/config.js');
const { default: settingsHistory } = await import('../../core/settings-history.js');
const { getSettingDefinition } = await import('../../core/settings-schema.js');
const { default: settingsUI } = await import('./settings-ui.js');
const { refreshRequiredIds } = await import('./settings-inspection.js');
const { registeredCommands } = await import('../../utils/command-registry.js');
const { IRON_COW_SETTINGS } = await import('./iron-cow-mode.js');
const { closeSettingsHistory, currentValues, describeMoment, planReturn, usableValue } =
    await import('./settings-history-dialog.js');

const MAP = 'script_settingsMap_alice';
const HISTORY = 'toolasha_local_settingsHistory_alice';
const SWITCH = 'actionBar_showRecycleTime';
const NUMBER = 'dungeonShopPlanner_days';

let data;
let holds;

const flush = (ms = 5000) => vi.advanceTimersByTimeAsync(ms);
const run = async (work) => {
    await flush();
    return work;
};
const at = (day, time = '09:12') => vi.setSystemTime(new Date(`${day}T${time}:00`));
const load = async (id = 'alice') => {
    session.id = id;
    config.clearSettingsCache();
    await run(config.loadSettings());
    await settingsHistory.settled();
    await flush();
};
const dialog = () => document.querySelector('.toolasha-settings-history');
const copies = () => [...document.querySelectorAll('.toolasha-settings-history-copy')];
const changes = () => [...document.querySelectorAll('.toolasha-settings-history-change')];
const press = (label) => [...dialog().querySelectorAll('button')].find((el) => el.textContent === label);
const openHistory = async () => {
    const host = document.createElement('div');
    settingsUI.addUtilityButtons(host);
    [...host.querySelectorAll('button')].find((el) => el.textContent === 'Settings history').click();
    await flush();
};
/** Everything the stored map and the live one hold, to prove nothing was written */
const stored = () => JSON.stringify([data.get(MAP), currentValues()]);

beforeEach(async () => {
    vi.useFakeTimers();
    at('2026-12-01');
    toasts.length = 0;
    const fake = createFakeDb({});
    ({ data, holds } = fake);
    storage.db = fake.db;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    session.id = 'alice';
    settingsStorage.setCharacterId('alice', 'alice');
    settingsHistory._notedDay.clear();
    settingsUI.config = config;
    const defaults = structuredClone(await run(settingsStorage.loadSettings()));
    data.set(MAP, defaults);
    data.set(
        'script_settingsMap_shared',
        Object.fromEntries(settingsStorage.sharedSettingIds().map((id) => [id, structuredClone(defaults[id])]))
    );
    await load();
    settingsUI.currentSettings = settingsUI.snapshotSettings();
});

afterEach(async () => {
    closeSettingsHistory();
    config.clearSettingsCache();
    vi.clearAllTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage.db = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

/** The next day, with one switch and one number changed by the player */
async function changeTwo() {
    at('2026-12-02');
    await load();
    const was = { [SWITCH]: config.getSetting(SWITCH), [NUMBER]: config.getSettingValue(NUMBER) };
    config.setSetting(SWITCH, !was[SWITCH]);
    config.setSettingValue(NUMBER, getSettingDefinition(NUMBER).max);
    await flush();
    return was;
}

describe('the list and the changes', () => {
    test('says when the first copy will exist', async () => {
        data.delete(HISTORY);
        await openHistory();
        expect(dialog().textContent).toContain('No copies yet.');
        expect(copies()).toHaveLength(0);
    });

    test('an unreadable history is not called empty', async () => {
        vi.spyOn(settingsHistory, 'read').mockResolvedValue({ readable: false, days: [], before: [] });
        await openHistory();
        expect(dialog().textContent).toContain('could not be read');
    });

    test('a copy the same as now says so and offers nothing', async () => {
        await openHistory();
        expect(dialog().textContent).toContain('Custom prices are not part of a copy.');
        expect(copies()[0].textContent).toContain('Same as now');
        copies()[0].click();
        expect(dialog().textContent).toContain('nothing to put back');
        expect(press('Put these back')).toBeUndefined();
    });

    test('the count, the rows and the write are the same settings, and only the button writes', async () => {
        const was = await changeTwo();
        const untouched = stored();
        await openHistory();
        expect(copies()[0].textContent).toContain('2 settings differ');
        copies()[0].click();
        expect(
            changes()
                .map((row) => row.dataset.settingId)
                .sort()
        ).toEqual([NUMBER, SWITCH].sort());
        expect(changes()[0].textContent).toContain(getSettingDefinition(changes()[0].dataset.settingId).label);
        expect(stored()).toBe(untouched);

        const heard = [];
        const stop = config.onSettingChange(SWITCH, (value) => heard.push(value));
        press('Put these back').click();
        await flush();
        stop?.();
        expect(heard).toEqual([was[SWITCH]]);
        expect(config.getSetting(SWITCH)).toBe(was[SWITCH]);
        expect(config.getSettingValue(NUMBER)).toBe(was[NUMBER]);
        expect(data.get(MAP)[SWITCH].isTrue).toBe(was[SWITCH]);
        expect(dialog()).toBeNull();
        expect(toasts.at(-1).message).toContain('Put back 2 settings');
        // The state just before is a copy of its own, and leads back
        expect(data.get(HISTORY).before.at(-1).values[SWITCH]).toBe(!was[SWITCH]);
        // Stamped as an edit made now, which is what sync compares
        expect(data.get(`settings_changedAt_${MAP}`)[SWITCH].at).toBeGreaterThanOrEqual(
            new Date('2026-12-02T09:12:00').getTime()
        );
    });

    // A copy without marks (every older one) leaves the setting's own as it is
    test.each([
        ['typed by the player', { typed: true }, true],
        ['with no mark', undefined, undefined],
    ])('a bench value %s comes back as the copy held it', async (_name, options, typed) => {
        const LEVEL = 'enhanceSim_enhancingLevel';
        config.setSettingValue(LEVEL, 140, options);
        await flush();
        at('2026-12-02');
        await load();
        // Reset to pro defaults
        config.setSettingValue(LEVEL, 145, { typed: false });
        await flush();

        await openHistory();
        copies()[0].click();
        press('Put these back').click();
        await flush();

        expect(config.getSettingValue(LEVEL)).toBe(140);
        expect(data.get(MAP)[LEVEL].typed).toBe(typed);
    });

    test('145 in a copy an older build made comes back as typed', async () => {
        const LEVEL = 'enhanceSim_enhancingLevel';
        config.setSettingValue(LEVEL, 145);
        await flush();
        at('2026-12-02');
        await load();
        const record = data.get(HISTORY);
        // What an older build's copy lacks: the marks, and the settings this build added
        for (const copy of record.days) {
            delete copy.values._typed;
            delete copy.values.enhanceSim_proCustom;
        }
        data.set(HISTORY, record);
        config.setSettingValue(LEVEL, 150, { typed: false });
        await flush();

        await openHistory();
        copies()[0].click();
        press('Put these back').click();
        await flush();

        expect(data.get(MAP)[LEVEL].typed).toBe(true);
    });

    test('Back and Escape change nothing', async () => {
        await changeTwo();
        const untouched = stored();
        await openHistory();
        copies()[0].click();
        press('Back').click();
        expect(copies()).toHaveLength(1);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(dialog()).toBeNull();
        expect(stored()).toBe(untouched);
    });

    test('moments read as today, yesterday, then the weekday and date', () => {
        at('2026-12-02', '20:00');
        expect(describeMoment(new Date('2026-12-02T09:12:00').getTime())).toMatch(/^Today, 0?9:12/);
        expect(describeMoment(new Date('2026-12-01T09:12:00').getTime())).toMatch(/^Yesterday, /);
        expect(describeMoment(new Date('2026-11-29T09:12:00').getTime())).toMatch(/^Sunday, Nov 29, /);
    });
});

test('an open panel shows what was put back, switches and other inputs alike', async () => {
    const was = await changeTwo();
    settingsUI.currentSettings = settingsUI.snapshotSettings();
    const panel = document.createElement('div');
    for (const id of [SWITCH, NUMBER]) {
        const row = document.createElement('div');
        row.className = 'toolasha-setting';
        row.dataset.settingId = id;
        const holder = document.createElement('div');
        holder.className = 'toolasha-setting-input';
        holder.innerHTML = settingsUI.generateSettingInput(id, getSettingDefinition(id));
        row.append(holder);
        panel.append(row);
    }
    document.body.append(panel);
    expect(document.getElementById(SWITCH).checked).toBe(!was[SWITCH]);
    await openHistory();
    copies()[0].click();
    press('Put these back').click();
    await flush();
    expect(document.getElementById(SWITCH).checked).toBe(was[SWITCH]);
    expect(Number(document.getElementById(NUMBER).value)).toBe(was[NUMBER]);
    expect(settingsUI.currentSettings[NUMBER].value).toBe(was[NUMBER]);
});

describe('the copy before an import or a reset', () => {
    const ask = async (answer, work) => {
        const asking = work();
        await flush();
        const button = [...document.querySelectorAll('button')].find((el) => el.textContent === answer);
        button?.click();
        return run(asking);
    };

    test('holds what was there, and the reset runs after it', async () => {
        const was = await changeTwo();
        vi.stubGlobal('alert', () => {});
        vi.spyOn(window.location, 'reload').mockImplementation(() => {});
        await ask('Reset everything', () => settingsUI.handleReset());
        vi.unstubAllGlobals();
        expect(data.get(HISTORY).before.at(-1).values[SWITCH]).toBe(!was[SWITCH]);
        expect(config.getSetting(SWITCH)).toBe(getSettingDefinition(SWITCH).default);
    });

    test('of a second reset does not take the place of the one before the first', async () => {
        const was = await changeTwo();
        vi.stubGlobal('alert', () => {});
        vi.spyOn(window.location, 'reload').mockImplementation(() => {});
        for (let time = 0; time < 7; time++) {
            await ask('Reset everything', () => settingsUI.handleReset());
            await load();
        }
        vi.unstubAllGlobals();
        expect(data.get(HISTORY).before[0].values[SWITCH]).toBe(!was[SWITCH]);
    });

    test('that cannot be kept is asked about, and Cancel changes nothing', async () => {
        await changeTwo();
        const untouched = stored();
        vi.spyOn(settingsHistory, 'saveBefore').mockResolvedValue(null);
        expect(await ask('Cancel', () => settingsUI._keepBefore('reset', 'Reset anyway', 'alice'))).toBeNull();
        expect(await ask('Reset anyway', () => settingsUI._keepBefore('reset', 'Reset anyway', 'alice'))).toEqual({
            token: null,
        });
        expect(stored()).toBe(untouched);
    });

    test('is not taken for another character', async () => {
        expect(await run(settingsUI._keepBefore('import', 'Import anyway', 'bob'))).toBeNull();
        expect(data.get(HISTORY).before).toEqual([]);
        expect(data.has('toolasha_local_settingsHistory_bob')).toBe(false);
    });
});

test('settings that could not be saved are not said to be put back', async () => {
    await changeTwo();
    await openHistory();
    copies()[0].click();
    const saveBefore = settingsHistory.saveBefore.bind(settingsHistory);
    vi.spyOn(settingsHistory, 'saveBefore').mockImplementation(async (...args) => {
        const token = await saveBefore(...args);
        holds.refuse = true;
        return token;
    });
    press('Put these back').click();
    await flush();
    holds.refuse = false;
    expect(toasts.map(({ message }) => message).join()).not.toContain('Put back');
    expect(toasts.at(-1).message).toContain('Not all of the settings from');
    expect(toasts.at(-1).options.kind).toBe('error');
    expect(data.get(HISTORY).before.at(-1)).not.toHaveProperty('after');
});

test('a save refused for the settings alone does not mark the return as run', async () => {
    await changeTwo();
    await openHistory();
    copies()[0].click();
    vi.spyOn(config, 'saveSettings').mockResolvedValue(false);
    press('Put these back').click();
    await flush();
    expect(data.get(HISTORY).before).toHaveLength(1);
    expect(data.get(HISTORY).before[0]).not.toHaveProperty('after');
});

test('settings another tab changed since are read first, and the list drawn again', async () => {
    const was = await changeTwo();
    await openHistory();
    copies()[0].click();
    // The other tab puts one back itself
    const map = data.get(MAP);
    data.set(MAP, { ...map, [SWITCH]: { ...map[SWITCH], isTrue: was[SWITCH] } });
    press('Put these back').click();
    await flush();
    expect(dialog().textContent).toContain('nothing was put back');
    expect(changes().map((row) => row.dataset.settingId)).toEqual([NUMBER]);
    expect(data.get(HISTORY).before).toEqual([]);
});

test('a copy used again is listed first, under the change it was kept for last', async () => {
    await changeTwo();
    const values = settingsHistory.valuesOf((id) => config.getSettingEntry(id));
    const keep = async (kind, time) => {
        at('2026-12-02', time);
        const token = await run(settingsHistory.saveBefore('alice', kind, values));
        await run(settingsHistory.commitBefore('alice', token));
        return token;
    };
    const first = await keep('restore', '15:00');
    const other = await run(settingsHistory.saveBefore('alice', 'reset', { ...values, [SWITCH]: !values[SWITCH] }));
    await run(settingsHistory.commitBefore('alice', other));
    expect(await keep('copy', '16:20')).toMatchObject({ at: first.at, reused: true });

    await openHistory();
    const rows = copies().map((row) => row.textContent);
    expect(rows.filter((text) => text.includes('Before'))).toHaveLength(2);
    expect(rows[1]).toContain('Before copying settings from another character');
    expect(rows[1]).toMatch(/Today, 0?(16|4):20/);
    expect(rows.join()).not.toContain('Before going back to a copy');
    // An earlier build finds what it reads
    expect(data.get(HISTORY).before.at(-1)).toMatchObject({ kind: 'restore', at: first.at, values });

    // One whose change did not run keeps the name it had
    const unused = await run(settingsHistory.saveBefore('alice', 'pull', values));
    await run(settingsHistory.settleBefore('alice', unused, values));
    expect((await run(settingsHistory.read('alice'))).before[0].kind).toBe('copy');
});

test('two copies made in one minute show their seconds, and only those', async () => {
    await changeTwo();
    for (const [index, time] of ['15:37:05', '15:38:10', '15:38:40'].entries()) {
        vi.setSystemTime(new Date(`2026-12-02T${time}`));
        const token = await run(settingsHistory.saveBefore('alice', 'restore', { [NUMBER]: index }));
        // The clock moves while the test waits, so the moments are set by hand
        const record = data.get(HISTORY);
        record.before.find((copy) => copy.at === token.at).at = new Date(`2026-12-02T${time}`).getTime();
        data.set(HISTORY, record);
    }
    at('2026-12-02', '15:50');
    await openHistory();
    const rows = copies()
        .map((row) => row.textContent)
        .filter((text) => text.includes('Before'));
    expect(new Set(rows).size).toBe(3);
    expect(rows[0]).toMatch(/:38:40/);
    expect(rows[1]).toMatch(/:38:10/);
    expect(rows[2]).toMatch(/:37(?!:)/);
});

test('the message after going back names at most three settings, with the count and a reload', () => {
    const ids = refreshRequiredIds().slice(0, 40);
    const changes = ids.map((id, index) => ({ id, label: `<${index}>` }));
    const say = (some) => {
        settingsUI._afterHistoryReturn({ changes: some, stored: true, moment: 'Today, 15:38', wasAutoDetect: false });
        return toasts.at(-1);
    };
    const { message, options } = say(changes);
    expect(message).toContain('Put back 40 settings');
    expect(message).toContain('Reload the page');
    expect(message.match(/<\d+>/g)).toEqual(['<0>', '<1>', '<2>']);
    expect(message).toContain('and 37 more');
    expect(options.action.label).toBe('Reload');
    expect(say(changes.slice(0, 3)).message).not.toContain('more');
});

describe.each(['the button', 'the Ctrl+K command'])('a sync pull asked for with %s', (from) => {
    const pull = async (work) => {
        const { default: syncManager } = await import('../sync/sync-manager.js');
        vi.spyOn(syncManager, 'pull').mockImplementation(async () => {
            work?.();
            return { ok: true };
        });
        if (from === 'the button') {
            const host = document.createElement('div');
            document.body.append(host);
            settingsUI.addSyncControls(host);
            [...host.querySelectorAll('button')].find((el) => el.textContent.includes('Pull from GitHub')).click();
            return flush();
        }
        vi.spyOn(syncManager, 'isConfigured').mockReturnValue(true);
        await run(syncManager.initialize());
        const command = registeredCommands().find(({ name }) => name === 'Sync pull');
        await run(command.run());
        syncManager.cleanup();
    };

    test('that changed settings leaves a copy from before it', async () => {
        const was = config.getSetting(SWITCH);
        await pull(() => {
            const map = data.get(MAP);
            data.set(MAP, { ...map, [SWITCH]: { ...map[SWITCH], isTrue: !was } });
        });
        expect(data.get(HISTORY).before).toHaveLength(1);
        expect(data.get(HISTORY).before[0]).toMatchObject({ kind: 'pull', values: { [SWITCH]: was } });
    });

    test('that changed none leaves none', async () => {
        await pull();
        expect(data.get(HISTORY).before).toEqual([]);
    });
});

describe('nothing is put back when', () => {
    test('the copy of the current settings cannot be saved first', async () => {
        await changeTwo();
        const untouched = stored();
        await openHistory();
        copies()[0].click();
        holds.refuse = true;
        press('Put these back').click();
        await flush(60_000);
        holds.refuse = false;
        expect(stored()).toBe(untouched);
        expect(dialog().textContent).toContain('could not be saved first');
    });

    test('the character changes with the dialog open', async () => {
        await changeTwo();
        const untouched = JSON.stringify(data.get(MAP));
        await openHistory();
        copies()[0].click();
        for (const listener of [...session.listeners.get('character_switching')]) listener();
        expect(dialog()).toBeNull();
        expect(JSON.stringify(data.get(MAP))).toBe(untouched);
    });

    test('the character changes while the copy saves, though no event came', async () => {
        await changeTwo();
        const untouched = stored();
        await openHistory();
        copies()[0].click();
        const saveBefore = settingsHistory.saveBefore.bind(settingsHistory);
        vi.spyOn(settingsHistory, 'saveBefore').mockImplementation(async (...args) => {
            const saved = await saveBefore(...args);
            session.id = 'bob';
            return saved;
        });
        press('Put these back').click();
        await flush();
        session.id = 'alice';
        expect(stored()).toBe(untouched);
        expect(dialog()).toBeNull();
        expect(data.get(HISTORY).before).toEqual([]);
    });

    test('the dialog is closed while the copy saves', async () => {
        await changeTwo();
        const untouched = stored();
        await openHistory();
        copies()[0].click();
        // Closed once the copy is in, before the first write
        const saveBefore = settingsHistory.saveBefore.bind(settingsHistory);
        vi.spyOn(settingsHistory, 'saveBefore').mockImplementation(async (...args) => {
            const token = await saveBefore(...args);
            closeSettingsHistory();
            return token;
        });
        press('Put these back').click();
        await flush();
        expect(stored()).toBe(untouched);
        expect(data.get(HISTORY).before).toEqual([]);
    });

    test('a setting changed after the list was drawn: the list is drawn again', async () => {
        const was = await changeTwo();
        await openHistory();
        copies()[0].click();
        config.setSetting(SWITCH, was[SWITCH]);
        press('Put these back').click();
        await flush();
        expect(config.getSettingValue(NUMBER)).toBe(getSettingDefinition(NUMBER).max);
        expect(dialog().textContent).toContain('nothing was put back');
        expect(changes()).toHaveLength(1);
    });
});

describe('what a return leaves alone', () => {
    const copyWith = (values) => ({ at: Date.now(), values: { ...currentValues(), ...values } });
    const ids = (plan) => plan.changes.map((change) => change.id);

    test('settings that no longer exist, that take the value no more, or that the copy never held', () => {
        const copy = copyWith({ gone_setting: true, [NUMBER]: 1e9, color_profit: 'red', [SWITCH]: 'yes' });
        delete copy.values.actionBar_showProfit;
        config.setSetting('actionBar_showProfit', !config.getSetting('actionBar_showProfit'));
        const plan = planReturn(copy);
        expect(ids(plan)).toEqual([]);
        expect(plan.unusable).toBe(3);
    });

    test('the split gist layout, which is named instead', () => {
        const plan = planReturn(copyWith({ sync_splitGist: !currentValues().sync_splitGist }));
        expect(ids(plan)).toEqual([]);
        expect(plan.byHand).toEqual([getSettingDefinition('sync_splitGist').label]);
    });

    test('sync turned on, or sending more: named, never done; turning it off is a change like any other', () => {
        const label = (id) => getSettingDefinition(id).label;
        const wider = planReturn(copyWith({ sync_enabled: true, sync_auto: true, sync_scope: 'everything' }));
        expect(ids(wider)).toEqual([]);
        expect(wider.byHand.sort()).toEqual([label('sync_enabled'), label('sync_auto'), label('sync_scope')].sort());

        config.setSetting('sync_enabled', true);
        config.setSettingValue('sync_scope', 'everything');
        const narrower = planReturn(copyWith({ sync_enabled: false, sync_scope: 'settings' }));
        expect(ids(narrower).sort()).toEqual(['sync_enabled', 'sync_scope']);
        expect(narrower.byHand).toEqual([]);
    });

    test('credentials, even from a record that somehow holds one', () => {
        expect(ids(planReturn(copyWith({ sync_token: 'ghp_X' })))).toEqual([]);
    });

    test('what Iron Cow Mode locks, while it is on or when the copy was taken with it on', () => {
        const locked = [...IRON_COW_SETTINGS].find((id) => typeof currentValues()[id] === 'boolean');
        const copy = copyWith({ [locked]: !currentValues()[locked], [SWITCH]: !currentValues()[SWITCH] });
        expect(ids(planReturn(copy)).sort()).toEqual([locked, SWITCH].sort());

        const during = { ...copy, values: { ...copy.values, ironCow_enabled: true } };
        expect(ids(planReturn(during))).toEqual([SWITCH]);
        expect(planReturn(during).locked).toBe(1);

        config.setSetting('ironCow_enabled', true);
        expect(ids(planReturn(copy))).toEqual([SWITCH]);
    });

    test('values are checked against the type and its choices', () => {
        const select = { type: 'select', options: [{ value: 'a', label: 'A' }] };
        expect(usableValue(select, 'a').ok).toBe(true);
        expect(usableValue(select, 'b').ok).toBe(false);
        expect(usableValue({ type: 'number', min: 1, max: 5 }, '')).toEqual({ ok: false });
        expect(usableValue({ type: 'number', min: 1, max: 5 }, '3')).toEqual({ ok: true, value: 3 });
        expect(usableValue({ type: 'template' }, '{bad').ok).toBe(false);
        expect(usableValue({ type: 'enhanceGear' }, { enabled: true, level: 21 }).ok).toBe(false);
    });
});

test('after the original script dropped settings, one notice leads to a return that brings every one back', async () => {
    const own = Object.entries(data.get(MAP)).filter(
        ([id, entry]) =>
            entry.type === 'checkbox' &&
            !UPSTREAM_SETTING_IDS.includes(id) &&
            !IRON_COW_SETTINGS.has(id) &&
            !settingsStorage.sharedSettingIds().includes(id) &&
            !['ironCow_enabled', 'sync_splitGist', 'pricing_useLivePrices'].includes(id)
    );
    for (const [id] of own) config.setSetting(id, !config.getSetting(id));
    await flush();
    at('2026-12-02');
    await load();
    const mine = currentValues();

    const map = data.get(MAP);
    const reduced = Object.fromEntries(UPSTREAM_SETTING_IDS.filter((id) => map[id]).map((id) => [id, map[id]]));
    reduced.combatStatsChatMessage = { ...reduced.combatStatsChatMessage, frozenLocale: 'en' };
    data.set(MAP, reduced);
    // Choices from before changes were stamped: only there would a value filled in by a save be stamped as a default
    data.delete(`settings_changedAt_${MAP}`);

    const stop = settingsHistory.onLoss((id, loss) => settingsUI._announceSettingsLoss(id, loss));
    await load();
    await load();
    stop();
    const notices = toasts.filter(({ message }) => message.includes('Another version of this script'));
    expect(notices).toHaveLength(1);
    // Not simply the ones changed above: a few dropped ids are pinned to an older default on load
    const lost = Object.keys(mine).filter(
        (id) => currentValues()[id] !== mine[id] && typeof mine[id] !== 'object'
    ).length;
    expect(lost).toBeGreaterThan(200);
    expect(notices[0].message).toContain(`removed ${lost} of your settings`);

    const good = data.get(HISTORY).loss.copyAt;
    expect(data.get(HISTORY).guard).toEqual([good]);
    notices[0].options.onClose('action');
    await flush();
    expect(data.get(HISTORY).guard).toEqual([good]);
    const before = currentValues();
    notices[0].options.action.onClick();
    await flush();
    expect(changes().length).toBe(lost);
    at('2026-12-02', '20:00');
    const pressed = Date.now();
    press('Put these back').click();
    await flush();
    expect(currentValues()).toEqual(mine);
    // Each stamped as the player's change made now; one stamped as a filled-in default would lose to any other device
    const stamps = data.get(`settings_changedAt_${MAP}`);
    const put = own.filter(([id]) => currentValues()[id] !== before[id]).map(([id]) => id);
    expect(put.length).toBeGreaterThan(200);
    expect(put.filter((id) => stamps[id]?.fill || !(stamps[id]?.at >= pressed))).toEqual([]);
    for (const [id] of own) expect(data.get(MAP)[id].isTrue).toBe(mine[id]);
    expect(data.get(HISTORY).guard).toEqual([]);
});

test('closing the notice lets the copy it points at go like any other', async () => {
    data.set(HISTORY, { ...data.get(HISTORY), guard: [5], loss: { at: 6, copyAt: 5, count: 30, open: true } });
    await run(settingsUI._announceSettingsLoss('alice', { at: 6, copyAt: 5, count: 30 }));
    toasts.at(-1).options.onClose('dismiss');
    await flush();
    expect(data.get(HISTORY).guard).toEqual([]);
});
