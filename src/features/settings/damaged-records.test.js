/** @vitest-environment happy-dom
 *
 * A saved record the browser can no longer read, as the player meets it: one notice per record, a line in
 * Settings → Diagnostics naming it in plain words, and a Clear button that deletes exactly that record only after
 * the player confirms, and only for a record no sync carries.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

// `damaged` is this tab's list; `onDisk` is which records are really damaged right now (another tab may have
// cleared and rewritten one this tab still lists)
const fake = vi.hoisted(() => ({ damaged: [], onDisk: null, listeners: new Set(), deletes: [], readable: true }));

vi.mock('../../core/storage.js', () => ({
    default: {
        damagedRecords: () => fake.damaged.map((entry) => ({ ...entry })),
        onDamagedRecord: (fn) => {
            fake.listeners.add(fn);
            return () => fake.listeners.delete(fn);
        },
        // As the real one: read again, and deleted only if still damaged on disk
        deleteIfDamaged: async (key, store) => {
            const onDisk = fake.onDisk ?? new Set(fake.damaged.map((entry) => entry.key));
            fake.damaged = fake.damaged.filter((entry) => !(entry.key === key && entry.store === store));
            if (!onDisk.has(key)) return { deleted: false, reason: 'readable' };
            fake.deletes.push({ key, store });
            return { deleted: true };
        },
        getAllChecked: async () => ({ ok: fake.readable, rows: {} }),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { isFeatureEnabled: () => true, getSettingValue: () => null, getSetting: () => false },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => 'Tester' } }));
vi.mock('../../core/feature-registry.js', () => ({
    default: { getAllFeatures: () => [], checkFeatureHealth: () => [], evaluateGate: () => false },
}));
vi.mock('../dev/health-status.js', () => ({
    buildDiagnosticReport: () => 'health report (mocked)',
    refreshStorageFacts: async () => {},
}));

const toasts = vi.hoisted(() => []);
vi.mock('../../utils/toast.js', () => ({
    showToast: (message, options) => {
        toasts.push({ message, ...options });
        return null;
    },
}));
const dialog = vi.hoisted(() => ({ answer: null, asked: [] }));
vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: async (question) => {
        dialog.asked.push(question);
        return dialog.answer;
    },
}));

const { watchDamagedRecords, describeDamagedRecord, clearDamagedRecord } = await import('./damaged-records.js');
const { createDiagnosticsSection } = await import('./diagnostics-section.js');

const CHAT = { store: 'settings', key: 'toolasha_local_chatHistory_public', error: 'NotReadableError: x', at: 1 };
const SETTINGS = { store: 'settings', key: 'script_settingsMap_c1', error: 'NotReadableError: x', at: 1 };

const emptyLog = { getEntries: () => [], clear: () => {}, subscribe: () => () => {} };

/** Open a Diagnostics section on the page, with the real damaged-record wiring behind it */
function openSection() {
    const section = createDiagnosticsSection({
        errorLog: emptyLog,
        status: () => ({ version: '1', buildStamp: null, server: 'test', character: 'Tester', ready: true }),
        enabledFeatures: () => [],
        reloadLog: { readEntries: async () => [], formatReloadLog: () => '', clearLog: async () => true },
    });
    document.body.appendChild(section.element);
    section.open();
    return section;
}

/** Let the click handler's awaits settle */
const settle = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

let section = null;
beforeEach(() => {
    fake.damaged = [];
    fake.onDisk = null;
    fake.listeners.clear();
    fake.deletes = [];
    fake.readable = true;
    toasts.length = 0;
    dialog.answer = null;
    dialog.asked = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    section?.destroy();
    section = null;
    document.body.textContent = '';
    vi.restoreAllMocks();
});

describe('the notice', () => {
    test('says once per record per page, for one found before the watch and one found after', () => {
        fake.damaged = [CHAT];
        const stop = watchDamagedRecords();
        for (const fn of fake.listeners) fn(CHAT);
        for (const fn of fake.listeners) fn(SETTINGS);
        for (const fn of fake.listeners) fn(SETTINGS);
        stop();

        expect(toasts).toHaveLength(2);
        expect(toasts[0].message).toMatch(/saved public chat history on this device/);
        expect(toasts[0].message).toMatch(/Diagnostics can clear it/);
        expect(toasts[1].message).toMatch(/Toolasha settings/);
        expect(toasts[1].message).toMatch(/Sync pauses/);
    });
});

describe('what each record is called and whether it may be cleared', () => {
    test('device-local chat history may be cleared; a settings map or another script’s record may not', () => {
        expect(describeDamagedRecord(CHAT)).toMatchObject({ travels: false, pausesSync: false, clearable: true });
        expect(describeDamagedRecord(SETTINGS)).toMatchObject({ travels: true, pausesSync: true, clearable: false });
        expect(describeDamagedRecord({ store: 'settings', key: 'toolasha_sync_baseline' })).toMatchObject({
            travels: false,
            pausesSync: true,
            unlinkRewrites: true,
            clearable: false,
        });
        expect(describeDamagedRecord({ store: 'settings', key: 'otherScript_data' })).toMatchObject({
            clearable: false,
        });
        expect(describeDamagedRecord({ store: 'settings', key: 'toolasha_local_chatHistory_guild_1865' }).what).toBe(
            'saved guild chat history on this device'
        );
        // One public channel's own record names no whispers: clearing it loses that channel's lines only.
        expect(describeDamagedRecord({ store: 'settings', key: 'toolasha_local_chatHistory_public_trade' }).what).toBe(
            'saved public chat history on this device'
        );
    });
});

describe('Settings → Diagnostics', () => {
    test('names the damaged record and clears exactly it, and only after the player confirms', async () => {
        fake.damaged = [CHAT, { ...CHAT, key: 'toolasha_local_chatHistory_guild_1865' }];
        section = openSection();
        const rows = document.querySelectorAll('.toolasha-diagnostics-damaged');
        expect(rows).toHaveLength(2);
        expect(rows[0].textContent).toMatch(/saved public chat history on this device/);
        expect(rows[0].textContent).toMatch(/never travels with sync/);

        // Dismissed: nothing is deleted
        dialog.answer = null;
        rows[0].querySelector('.toolasha-diagnostics-clear-damaged').click();
        await settle();
        expect(dialog.asked).toHaveLength(1);
        expect(fake.deletes).toEqual([]);

        // Cancel: nothing is deleted
        dialog.answer = 'cancel';
        document.querySelector('.toolasha-diagnostics-clear-damaged').click();
        await settle();
        expect(fake.deletes).toEqual([]);

        // Confirmed: that one record, and nothing else
        dialog.answer = 'clear';
        document
            .querySelector('.toolasha-diagnostics-damaged[data-key="toolasha_local_chatHistory_public"] button')
            .click();
        await settle();
        expect(dialog.asked.at(-1).message).toMatch(/toolasha_local_chatHistory_public/);
        expect(fake.deletes).toEqual([{ key: 'toolasha_local_chatHistory_public', store: 'settings' }]);
        expect(document.querySelectorAll('.toolasha-diagnostics-damaged')).toHaveLength(1);
        expect(document.querySelector('.toolasha-diagnostics-damaged-note').textContent).toMatch(/reads in full again/);
    });

    test('a record a sync carries is named without a Clear button, and is never deleted', async () => {
        fake.damaged = [SETTINGS];
        section = openSection();
        const row = document.querySelector('.toolasha-diagnostics-damaged');
        expect(row.textContent).toMatch(/Toolasha settings/);
        expect(row.textContent).toMatch(/gist keeps its copy/);
        expect(row.querySelector('button')).toBeNull();

        dialog.answer = 'clear';
        expect(await clearDamagedRecord(SETTINGS)).toMatchObject({ cleared: false, reason: 'synced' });
        expect(dialog.asked).toHaveLength(0);
        expect(fake.deletes).toEqual([]);
    });

    test('a record found while the section is open appears without reopening it', () => {
        section = openSection();
        expect(document.querySelectorAll('.toolasha-diagnostics-damaged')).toHaveLength(0);
        fake.damaged = [CHAT];
        for (const fn of fake.listeners) fn(CHAT);
        expect(document.querySelectorAll('.toolasha-diagnostics-damaged')).toHaveLength(1);
    });
});

describe('pre-PR review: stale lists and the wording for records sync pauses on', () => {
    test("two tabs list it; tab A cleared it and the chat rewrote it: tab B's Clear deletes nothing", async () => {
        fake.damaged = [CHAT];
        // Healthy on disk again: tab A cleared it and the chat wrote a fresh record
        fake.onDisk = new Set();
        section = openSection();
        dialog.answer = 'clear';

        document.querySelector('.toolasha-diagnostics-clear-damaged').click();
        await settle();

        expect(fake.deletes).toEqual([]);
        expect(document.querySelector('.toolasha-diagnostics-damaged-note').textContent).toMatch(/not-damaged/);
    });

    test('a legacy key-migration record says sync pauses, not that sync goes on', () => {
        fake.damaged = [{ store: 'settings', key: 'settings_key_migrations_v2_script_settingsMap_c1', at: 1 }];
        section = openSection();
        const row = document.querySelector('.toolasha-diagnostics-damaged');
        expect(row.textContent).toMatch(/pauses while it is damaged/);
        expect(row.textContent).not.toMatch(/goes on without it/);
        expect(row.querySelector('button')).toBeNull();
    });

    test("sync's own records say they never travel and that sync pauses; Unlink gist is named only where it rewrites", () => {
        fake.damaged = [
            { store: 'settings', key: 'toolasha_sync_baseline', at: 1 },
            { store: 'settings', key: 'toolasha_sync_externalKeys', at: 1 },
        ];
        section = openSection();
        const [baseline, registry] = document.querySelectorAll('.toolasha-diagnostics-damaged');
        for (const row of [baseline, registry]) {
            expect(row.textContent).toMatch(/never travels with sync, but sync reads it/);
            expect(row.textContent).not.toMatch(/Sync carries this record/);
            expect(row.querySelector('button')).toBeNull();
        }
        expect(baseline.textContent).toMatch(/Unlink gist/);
        expect(registry.textContent).not.toMatch(/Unlink gist/);
    });
});
