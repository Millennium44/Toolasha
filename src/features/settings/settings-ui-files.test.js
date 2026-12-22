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
        getJSON: async (key, _store, fallback = null) => (mocks.store.has(key) ? mocks.store.get(key) : fallback),
        parseJSON: (raw, _key, fallback) => {
            if (raw == null) return fallback;
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
        },
        set: async (key, value) => {
            mocks.store.set(key, value);
            return true;
        },
        setJSON: async (key, value) => {
            mocks.store.set(key, value);
            return true;
        },
        setMany: async (entries) => {
            for (const [key, value] of Object.entries(entries)) mocks.store.set(key, value);
            return true;
        },
        tryGet: async (key) =>
            mocks.store.has(key) ? { found: true, value: mocks.store.get(key) } : { found: false, value: null },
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
    settingsStorage.setCharacterId('alice', 'Alice');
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

    test('an older file that carries a token still sets it', async () => {
        mocks.store.set(SHARED, secrets());

        await importFile(JSON.stringify({ [SHARED]: { sync_token: { id: 'sync_token', value: 'ghp_NEW' } } }));

        expect(mocks.store.get(SHARED).sync_token.value).toBe('ghp_NEW');
        expect(mocks.store.get(SHARED).sync_passphrase.value).toBe('hunter2');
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
