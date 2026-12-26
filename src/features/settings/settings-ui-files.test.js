/**
 * @vitest-environment happy-dom
 *
 * Export Settings and Import Settings, pressed as buttons, over the real settings storage.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ store: new Map() }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => (mocks.store.has(key) ? mocks.store.get(key) : fallback),
        // As the real store: a failed read answers the fallback, the same as an absent key
        getJSON: async (key, _store, fallback = null) =>
            mocks.store.has(key) && mocks.unreadable !== key ? mocks.store.get(key) : fallback,
        parseJSON: (raw, _key, fallback) => {
            if (raw == null) return fallback;
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
        },
        set: async (key, value) => {
            mocks.store.set(key, value);
            mocks.onWrite?.(key);
            return true;
        },
        setJSON: async (key, value) => {
            mocks.store.set(key, value);
            mocks.onWrite?.(key);
            return true;
        },
        setMany: async (entries) => {
            for (const [key, value] of Object.entries(entries)) mocks.store.set(key, value);
            return true;
        },
        tryGet: async (key) => {
            // As the real store: null is a failed read, never "absent"
            if (mocks.unreadable === key) return null;
            return mocks.store.has(key) ? { found: true, value: mocks.store.get(key) } : { found: false, value: null };
        },
        update: async (key, mutate) => {
            const next = mutate(mocks.store.get(key), mocks.store.has(key));
            if (next !== undefined) mocks.store.set(key, next);
            return { written: next !== undefined, value: mocks.store.get(key) };
        },
        tryGetAllKeys: async () => [...mocks.store.keys()],
        getAll: async () => Object.fromEntries(mocks.store),
        delete: async (key) => {
            mocks.store.delete(key);
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'alice', getCurrentCharacterName: () => 'Alice', on: vi.fn() },
}));

import config from '../../core/config.js';
import settingsStorage from '../../core/settings-storage.js';
import settingsUI from './settings-ui.js';

const OWN = 'script_settingsMap_alice';
const ALT = 'script_settingsMap_bob';
const SHARED = 'script_settingsMap_shared';

const secrets = () => ({
    sync_token: { id: 'sync_token', type: 'password', value: 'ghp_SECRET' },
    sync_passphrase: { id: 'sync_passphrase', type: 'password', value: 'hunter2' },
});
const choice = () => ({ totalActionTime: { id: 'totalActionTime', type: 'checkbox', isTrue: false } });

/** The utility row's real button with this label */
function button(label) {
    document.body.innerHTML = '';
    const host = document.createElement('div');
    document.body.appendChild(host);
    settingsUI.addUtilityButtons(host);
    return [...host.querySelectorAll('button')].find((el) => el.textContent === label);
}

async function exportedFile() {
    let blob = null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
        blob = value;
        return 'blob:settings';
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    button('Export Settings').click();
    await vi.waitFor(() => expect(blob).not.toBeNull());
    return blob.text();
}

async function importFile(text) {
    let done;
    const finished = new Promise((resolve) => (done = resolve));
    vi.stubGlobal('alert', (message) => done(message));
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function () {
        const event = new Event('change');
        Object.defineProperty(this, 'files', { value: [{ text: async () => text }] });
        this.dispatchEvent(event);
    });
    button('Import Settings').click();
    return finished;
}

beforeEach(() => {
    mocks.store.clear();
    mocks.unreadable = null;
    mocks.onWrite = null;
    settingsStorage.setCharacterId('alice', 'Alice');
    // Settings in hand, so an import keeps its copy without asking
    vi.spyOn(config, 'readStoredSettings').mockImplementation(() => settingsStorage.readStoredSettings('alice'));
    vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});

describe('the GitHub token and passphrase in a settings file', () => {
    test('Export Settings writes neither, from any map, and keeps the rest', async () => {
        mocks.store.set(OWN, { ...secrets(), ...choice() });
        mocks.store.set(ALT, JSON.stringify({ ...secrets(), ...choice() }));
        mocks.store.set(SHARED, secrets());
        mocks.store.set('script_settingsMap', secrets());

        const text = await exportedFile();

        expect(text).not.toContain('ghp_SECRET');
        expect(text).not.toContain('hunter2');
        const file = JSON.parse(text);
        expect(file[OWN].totalActionTime.isTrue).toBe(false);
        expect(JSON.parse(file[ALT]).totalActionTime.isTrue).toBe(false);
        // The export leaves the stored maps alone
        expect(mocks.store.get(SHARED).sync_token.value).toBe('ghp_SECRET');
    });

    test('importing a file without them keeps the ones this device holds', async () => {
        mocks.store.set(OWN, secrets());
        mocks.store.set(SHARED, secrets());

        await importFile(JSON.stringify({ [OWN]: choice(), [SHARED]: {} }));

        for (const key of [OWN, SHARED]) {
            expect(mocks.store.get(key).sync_token.value).toBe('ghp_SECRET');
            expect(mocks.store.get(key).sync_passphrase.value).toBe('hunter2');
        }
        expect(mocks.store.get(OWN).totalActionTime.isTrue).toBe(false);
    });

    const friend = () => ({
        sync_token: { id: 'sync_token', value: 'ghp_FRIEND' },
        sync_passphrase: { id: 'sync_passphrase', value: 'friendpass' },
        sync_enabled: { id: 'sync_enabled', isTrue: true },
        sync_auto: { id: 'sync_auto', isTrue: true },
        sync_onSwitch: { id: 'sync_onSwitch', isTrue: true },
    });
    const friendFile = () =>
        JSON.stringify({ [OWN]: friend(), [SHARED]: JSON.stringify(friend()), script_settingsMap: friend() });
    const parsed = (key) => {
        const map = mocks.store.get(key);
        return typeof map === 'string' ? JSON.parse(map) : map;
    };

    test("a file's token and passphrase never replace this device's, and the player is told", async () => {
        mocks.store.set(OWN, secrets());
        mocks.store.set(SHARED, secrets());

        const message = await importFile(friendFile());

        for (const key of [OWN, SHARED]) {
            expect(parsed(key).sync_token.value).toBe('ghp_SECRET');
            expect(parsed(key).sync_passphrase.value).toBe('hunter2');
        }
        expect(JSON.stringify([...mocks.store.values()])).not.toMatch(/FRIEND|friendpass/);
        expect(message).toContain('token and passphrase in the file were ignored');
    });

    test('with no token here, a file sets none and does not turn sync on', async () => {
        mocks.store.set(SHARED, { sync_enabled: { id: 'sync_enabled', isTrue: false } });

        await importFile(friendFile());

        for (const key of [OWN, SHARED, 'script_settingsMap']) {
            const map = parsed(key);
            expect(map.sync_token).toBeUndefined();
            expect(map.sync_passphrase).toBeUndefined();
            expect(map.sync_auto).toBeUndefined();
            expect(map.sync_onSwitch).toBeUndefined();
        }
        expect(parsed(SHARED).sync_enabled.isTrue).toBe(false);
        expect(parsed(OWN).sync_enabled).toBeUndefined();
    });

    test("the settings mirror's own copy still restores the player's token", async () => {
        mocks.store.set(SHARED, { sync_enabled: { id: 'sync_enabled', isTrue: false } });

        await settingsStorage.importSettings(JSON.stringify({ [OWN]: secrets() }), { ownData: true });

        expect(parsed(OWN).sync_token.value).toBe('ghp_SECRET');
    });

    test('a file without credentials says nothing about them', async () => {
        const message = await importFile(JSON.stringify({ [OWN]: choice() }));

        expect(message).not.toContain('ignored');
    });

    test('the device-wide map in a file is imported on a device that already has one', async () => {
        mocks.store.set(SHARED, secrets());

        const message = await importFile(
            JSON.stringify({ [SHARED]: { formatting_precision: { id: 'formatting_precision', value: 3 } } })
        );

        expect(mocks.store.get(SHARED).formatting_precision.value).toBe(3);
        expect(message).not.toContain('skipped');
    });
});

describe('a file whose settings map is not a map', () => {
    test.each([
        ['null', OWN, null],
        ['a list', OWN, []],
        ['text', OWN, 'oops'],
        ['a number', SHARED, 5],
    ])('%s is refused whole, with nothing written', async (_name, key, value) => {
        const before = { [OWN]: choice(), [SHARED]: secrets() };
        for (const [stored, map] of Object.entries(before)) mocks.store.set(stored, map);

        const message = await importFile(JSON.stringify({ toolasha_custom: 1, [key]: value }));

        expect(message).toContain('Failed to import');
        expect(Object.fromEntries(mocks.store)).toEqual(before);
    });
});

test('an import that goes ahead keeps the settings from just before it', async () => {
    mocks.store.set(OWN, choice());
    await importFile(JSON.stringify({ [OWN]: choice() }));
    expect(mocks.store.get('toolasha_local_settingsHistory_alice').before).toMatchObject([
        { kind: 'import', settle: true },
    ]);
});

describe('a map the import cannot read', () => {
    test.each([SHARED, OWN])('%s refuses the whole file before anything is written', async (key) => {
        mocks.store.set(OWN, secrets());
        mocks.store.set(SHARED, secrets());
        const before = Object.fromEntries(mocks.store);
        mocks.unreadable = key;

        const message = await importFile(JSON.stringify({ toolasha_custom: 1, [OWN]: choice(), [SHARED]: {} }));

        expect(message).toContain('Failed to import');
        expect(Object.fromEntries(mocks.store)).toEqual(before);
    });
});

describe('sync and machine settings in a file', () => {
    const entry = (id, fields) => ({ [id]: { id, ...fields } });
    const local = () => ({
        ...secrets(),
        ...entry('sync_enabled', { isTrue: true }),
        ...entry('sync_scope', { value: 'settings' }),
        ...entry('combatSim_maxThreads', { value: 2 }),
    });
    const theirs = () => ({
        ...entry('sync_enabled', { isTrue: false }),
        ...entry('sync_scope', { value: 'everything' }),
        ...entry('sync_auto', { isTrue: true }),
        ...entry('sync_onSwitch', { isTrue: true }),
        ...entry('sync_splitGist', { isTrue: true }),
        ...entry('combatSim_maxThreads', { value: 32 }),
        ...entry('combatSim_uncapThreads', { isTrue: true }),
    });

    test('change nothing on a device with a token, and the player is told', async () => {
        mocks.store.set(SHARED, local());
        mocks.store.set(OWN, choice());

        const message = await importFile(JSON.stringify({ [OWN]: theirs(), [SHARED]: theirs() }));

        expect(mocks.store.get(SHARED)).toEqual(local());
        expect(mocks.store.get(OWN)).toEqual({});
        expect(message).toContain('Sync settings were left as they are');
    });

    test('say nothing about sync when the file asks for what is already set', async () => {
        mocks.store.set(SHARED, local());

        const message = await importFile(JSON.stringify({ [SHARED]: entry('sync_scope', { value: 'settings' }) }));

        expect(message).not.toContain('Sync settings');
    });
});

describe('the device-wide map in a file', () => {
    test('is laid over the stored one, keeping the ids the file lacks', async () => {
        mocks.store.set(SHARED, {
            formatting_precision: { id: 'formatting_precision', value: 1 },
            color_profit: { id: 'color_profit', value: '#112233' },
        });

        await importFile(
            JSON.stringify({ [SHARED]: { formatting_precision: { id: 'formatting_precision', value: 3 } } })
        );

        expect(mocks.store.get(SHARED).formatting_precision.value).toBe(3);
        expect(mocks.store.get(SHARED).color_profit.value).toBe('#112233');
    });
});

describe('a save from another tab while the import runs', () => {
    test('keeps the token typed there', async () => {
        mocks.store.set(OWN, choice());
        mocks.store.set(SHARED, secrets());
        mocks.onWrite = (key) => {
            if (key !== OWN) return;
            mocks.onWrite = null;
            mocks.store.set(SHARED, { ...secrets(), sync_token: { id: 'sync_token', value: 'ghp_NEWER' } });
        };

        await importFile(JSON.stringify({ [OWN]: choice(), [SHARED]: {} }));

        expect(mocks.store.get(SHARED).sync_token.value).toBe('ghp_NEWER');
    });
});

describe('a device-wide color left at its default where the file was written', () => {
    const color = (value) => ({ color_profit: { id: 'color_profit', type: 'color', value } });
    const fallback = () => settingsStorage.buildDefaults().color_profit.value;

    test('comes back', async () => {
        mocks.store.set(SHARED, color('#112233'));

        await importFile(JSON.stringify({ [OWN]: color(fallback()), [SHARED]: {} }));

        expect(mocks.store.get(SHARED).color_profit.value).toBe(fallback());
    });

    test.each([
        ['this character’s copy is not the default', () => ({ [OWN]: color('#445566') })],
        ['another character’s copy disagrees', () => ({ [OWN]: color(fallback()), [ALT]: color('#445566') })],
    ])('is left alone when %s', async (_name, maps) => {
        mocks.store.set(SHARED, color('#112233'));

        await importFile(JSON.stringify({ ...maps(), [SHARED]: {} }));

        expect(mocks.store.get(SHARED).color_profit.value).toBe('#112233');
    });
});

describe('importing on a browser with nothing stored', () => {
    test('does not leave the split gist layout pinned off', async () => {
        settingsStorage.setCharacterId('alice', 'Alice');
        const file = { ...settingsStorage.buildDefaults(), ...choice() };

        await importFile(JSON.stringify({ [OWN]: file }));
        const loaded = await settingsStorage.loadSettings();

        expect(loaded.sync_splitGist.isTrue).toBe(true);
    });
});

describe('a stored map that cannot be read', () => {
    test('is what the alert says', async () => {
        mocks.store.set(SHARED, secrets());
        mocks.unreadable = SHARED;

        const message = await importFile(JSON.stringify({ [SHARED]: {} }));

        expect(message).toContain('saved on this device could not be read');
    });
});
