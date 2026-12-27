/**
 * A sync pull's settings are applied to the running page, through the real pull announcement.
 *
 * Real `config` and `settingsStorage` over an in-memory store: the pull writes a settings map the way the
 * importer does (straight into storage), then `announceSyncPullApplied` is what tells the page.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const stored = new Map();
const toasts = [];
/** Storage misbehaving: `refuse` fails map saves, `hold` is a promise a map save waits on before landing */
const gate = { refuse: false, hold: null };

vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: vi.fn((key, _area, defaultValue) => Promise.resolve(stored.get(`json:${key}`) ?? defaultValue)),
        parseJSON: vi.fn((raw, _key, defaultValue) => (raw == null ? defaultValue : raw)),
        setJSON: vi.fn((key, value) => {
            stored.set(`json:${key}`, JSON.parse(JSON.stringify(value)));
            return Promise.resolve(true);
        }),
        setMany: vi.fn(async (entries) => {
            if (gate.refuse) return false;
            if (gate.hold) await gate.hold;
            for (const [key, value] of Object.entries(entries)) {
                stored.set(`json:${key}`, JSON.parse(JSON.stringify(value)));
            }
            return true;
        }),
        get: vi.fn((key, _area, defaultValue) => Promise.resolve(stored.get(key) ?? defaultValue)),
        tryGet: vi.fn((key) => {
            const value = stored.get(`json:${key}`) ?? stored.get(key);
            return Promise.resolve(value != null ? { found: true, value } : { found: false, value: null });
        }),
        set: vi.fn((key, value) => {
            stored.set(key, value);
            return Promise.resolve(true);
        }),
        delete: vi.fn((key) => {
            stored.delete(`json:${key}`);
            stored.delete(key);
            return Promise.resolve(true);
        }),
        getAll: vi.fn(() => Promise.resolve({})),
        tryGetAllKeys: vi.fn(() => Promise.resolve([...stored.keys()].map((k) => k.replace(/^json:/, '')))),
        isRestorePending: vi.fn(() => false),
    },
}));

const dataManagerMock = vi.hoisted(() => ({ id: 'alice', name: 'Alice' }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => dataManagerMock.id,
        getCurrentCharacterName: () => dataManagerMock.name,
        rememberAutoReloadPreference: vi.fn(),
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: vi.fn(), off: vi.fn(), onSocketEvent: vi.fn(), offSocketEvent: vi.fn() },
}));
vi.mock('../../utils/toast.js', () => ({ showToast: (message, options) => toasts.push({ message, options }) }));

const { default: config } = await import('../../core/config.js');
const { default: settingsStorage } = await import('../../core/settings-storage.js');
const { default: storage } = await import('../../core/storage.js');
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
const { startSettingsPullAdoption } = await import('./settings-pull-adopt.js');
const { refreshRequiredIds } = await import('./settings-inspection.js');

const LIVE_ID = 'chat_24hrTimestamps';
const RELOAD_ID = 'chatCommands';

/** The map a pull writes: this character's stored map with some settings changed, as the importer lands it */
function pullInto(mapKey, changes) {
    const map = JSON.parse(JSON.stringify(stored.get(`json:${mapKey}`)));
    for (const [id, value] of Object.entries(changes)) map[id] = { ...map[id], isTrue: value };
    stored.set(`json:${mapKey}`, map);
}

/** Let the announcement's fire-and-forget listener finish */
async function settle() {
    for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

let stop;

beforeEach(async () => {
    stop?.();
    stored.clear();
    toasts.length = 0;
    gate.refuse = false;
    gate.hold = null;
    dataManagerMock.id = 'alice';
    dataManagerMock.name = 'Alice';
    config.settingChangeCallbacks = {};
    config.settingsLoadedCallbacks = [];
    config.settingsMap = {};
    config._dirtyKeys = new Set();
    config.characterSettingsLoaded = false;
    config.settingsOwner = null;
    // A character with saved settings, so the pull has a stored map to change
    stored.set('json:script_settingsMap_alice', JSON.parse(JSON.stringify(settingsStorage.buildDefaults())));
    await config.loadSettings();
    stop = startSettingsPullAdoption();
});

describe('a pull applies settings live', () => {
    test('the test settings are the kinds they claim to be', () => {
        expect(refreshRequiredIds()).toContain(RELOAD_ID);
        expect(refreshRequiredIds()).not.toContain(LIVE_ID);
    });

    test('a changed setting is applied and fires its listener', async () => {
        const seen = [];
        config.onSettingChange(LIVE_ID, (value) => seen.push(value));
        const before = config.getSetting(LIVE_ID);

        pullInto('script_settingsMap_alice', { [LIVE_ID]: !before });
        announceSyncPullApplied({
            settings: ['script_settingsMap_alice', 'settings_changedAt_script_settingsMap_alice'],
        });
        await settle();

        expect(config.getSetting(LIVE_ID)).toBe(!before);
        expect(seen).toEqual([!before]);
        expect(toasts).toEqual([]);
    });

    test('a setting changed here during the pull is not reverted', async () => {
        const before = config.getSetting(LIVE_ID);
        const other = 'chat_profileLink';
        const otherBefore = config.getSetting(other);
        const seen = [];
        config.onSettingChange(LIVE_ID, (value) => seen.push(value));
        // The pull brings a new value for one setting, and the stored read it triggers is when the player edits another
        pullInto('script_settingsMap_alice', { [other]: !otherBefore });
        const realTryGet = storage.tryGet.getMockImplementation();
        let edited = false;
        storage.tryGet.mockImplementation(async (key, ...rest) => {
            if (!edited && key === 'script_settingsMap_alice') {
                edited = true;
                config.setSetting(LIVE_ID, !before);
            }
            return realTryGet(key, ...rest);
        });

        announceSyncPullApplied({ settings: ['script_settingsMap_alice'] });
        await settle();
        storage.tryGet.mockImplementation(realTryGet);

        expect(edited).toBe(true);
        expect(config.getSetting(LIVE_ID)).toBe(!before);
        // No listener ever saw the player's setting put back to the old value
        expect(seen).not.toContain(before);
        expect(seen.at(-1)).toBe(!before);
        expect(config.getSetting(other)).toBe(!otherBefore);
        expect(stored.get('json:script_settingsMap_alice')[LIVE_ID].isTrue).toBe(!before);
        expect(stored.get('json:script_settingsMap_alice')[other].isTrue).toBe(!otherBefore);
    });

    test('an edit whose save the store refused at adoption is kept, not read back as the old value', async () => {
        const before = config.getSetting(LIVE_ID);
        const seen = [];
        config.onSettingChange(LIVE_ID, (value) => seen.push(value));
        gate.refuse = true;
        config.setSetting(LIVE_ID, !before);
        await settle();
        pullInto('script_settingsMap_alice', { chat_profileLink: !config.getSetting('chat_profileLink') });

        announceSyncPullApplied({ settings: ['script_settingsMap_alice'] });
        await settle();

        expect(config.getSetting(LIVE_ID)).toBe(!before);
        expect(seen).toEqual([!before]);
        // Still owed to storage, for the retry
        expect(config._dirtyKeys.has(LIVE_ID)).toBe(true);
        config._saveRetryTimer && clearTimeout(config._saveRetryTimer);
        config._saveRetryTimer = null;
    });

    test('an edit refused during adoption is saved by the retry once storage recovers', async () => {
        const before = config.getSetting(LIVE_ID);
        gate.refuse = true;
        config.setSetting(LIVE_ID, !before);
        await settle();
        pullInto('script_settingsMap_alice', { chat_profileLink: !config.getSetting('chat_profileLink') });
        announceSyncPullApplied({ settings: ['script_settingsMap_alice'] });
        await settle();
        expect(stored.get('json:script_settingsMap_alice')[LIVE_ID].isTrue).toBe(before);

        gate.refuse = false;
        // The retry backs off from two seconds; nothing else touches the setting meanwhile. Waited for by its result:
        // the save behind the retry takes as long as the machine needs
        await vi.waitFor(() => expect(stored.get('json:script_settingsMap_alice')[LIVE_ID].isTrue).toBe(!before), {
            timeout: 9000,
            interval: 50,
        });
        expect(config.getSetting(LIVE_ID)).toBe(!before);
    }, 10000);

    test('an edit whose save is still in flight when the pull is announced is kept and lands', async () => {
        const before = config.getSetting(LIVE_ID);
        const seen = [];
        config.onSettingChange(LIVE_ID, (value) => seen.push(value));
        let release;
        gate.hold = new Promise((resolve) => (release = resolve));
        config.setSetting(LIVE_ID, !before);
        await settle();
        pullInto('script_settingsMap_alice', { chat_profileLink: !config.getSetting('chat_profileLink') });

        announceSyncPullApplied({ settings: ['script_settingsMap_alice'] });
        await settle();
        release();
        await settle();

        expect(config.getSetting(LIVE_ID)).toBe(!before);
        expect(seen).toEqual([!before]);
        expect(stored.get('json:script_settingsMap_alice')[LIVE_ID].isTrue).toBe(!before);
    });

    test('another character’s map written by the pull is not applied', async () => {
        const seen = [];
        config.onSettingChange(LIVE_ID, (value) => seen.push(value));
        stored.set('json:script_settingsMap_bob', { [LIVE_ID]: { id: LIVE_ID, type: 'checkbox', isTrue: false } });
        const loads = vi.spyOn(config, 'loadSettings');

        announceSyncPullApplied({ settings: ['script_settingsMap_bob', 'settings_changedAt_script_settingsMap_bob'] });
        await settle();

        expect(loads).not.toHaveBeenCalled();
        expect(seen).toEqual([]);
        loads.mockRestore();
    });

    test('a setting that needs a reload still says so, naming only it', async () => {
        const before = config.getSetting(RELOAD_ID);
        const liveBefore = config.getSetting(LIVE_ID);
        pullInto('script_settingsMap_alice', { [RELOAD_ID]: !before, [LIVE_ID]: !liveBefore });

        announceSyncPullApplied({ settings: ['script_settingsMap_alice'] });
        await settle();

        expect(toasts).toHaveLength(1);
        expect(toasts[0].message).toContain('chat commands');
        expect(toasts[0].message).not.toContain('24');
        expect(toasts[0].options.action.label).toBe('Reload');
    });

    test('the device-wide map applies too', async () => {
        const shared = settingsStorage.sharedSettingIds()[0];
        expect(shared).toBeTruthy();
        const loads = vi.spyOn(config, 'loadSettings');
        announceSyncPullApplied({ settings: ['script_settingsMap_shared'] });
        await settle();
        expect(loads).toHaveBeenCalledTimes(1);
        loads.mockRestore();
    });
});
