/** @vitest-environment happy-dom
 *
 * Asking for notification permission, through the real config module.
 *
 * Config fires a key's change callbacks for a settings *load* that differs from the map in hand, not
 * only for a write. The first load of a page differs from the schema defaults for every notification the
 * player has on, so a per-key hook asked for permission on every page load, outside any gesture. These
 * tests drive the real loader and the real setter, not a hand-fired callback.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const KEY = 'notifications_browserEnabled';

const store = vi.hoisted(() => ({ stored: {} }));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: undefined }),
        set: () => {},
        get: async (_key, _store, fallback) => fallback,
        isRestorePending: () => false,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: vi.fn(), off: vi.fn(), onSocketEvent: vi.fn(), offSocketEvent: vi.fn() },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterId: null,
        getCurrentCharacterName: () => 'TestChar',
        getCurrentCharacterId: () => store.characterId ?? null,
        rememberAutoReloadPreference: () => {},
    },
}));
vi.mock('../../core/settings-storage.js', () => ({
    default: {
        lastLoadReadable: true,
        SAVE_ALL_KEYS: Symbol('settings.saveAllKeys'),
        saveSettings: vi.fn(() => Promise.resolve()),
        saveSettingsKeepingStored: vi.fn(() => Promise.resolve(true)),
        loadSettings: vi.fn(async () => ({ [KEY]: { isTrue: true } })),
        buildDefaults: vi.fn(() => ({ [KEY]: { isTrue: false } })),
        setCharacterId: vi.fn(),
        getCharacterStorageKey: () => 'script_settingsMap_char-1',
        SHARED_SETTINGS_KEY: 'script_settingsMap_shared',
    },
}));
vi.mock('../../utils/toast.js', () => ({ showToast: () => ({ element: {}, dismiss: () => {} }) }));
vi.mock('./notice-log.js', () => ({ appendNotice: vi.fn() }));

const { default: config } = await import('../../core/config.js');
// Importing the service installs its setting hook against the real config
await import('./notification-service.js');

beforeEach(() => {
    globalThis.Notification = class {
        static permission = 'default';
        static requestPermission = vi.fn(async () => 'granted');
    };
});

describe('asking for permission through the real config', () => {
    test('a settings load that finds a notification on asks for nothing; switching one on asks once', async () => {
        // Defaults first (no character yet), then the character's stored map, which has it on
        store.characterId = null;
        await config.loadSettings();
        expect(config.getSetting(KEY)).toBe(false);

        store.characterId = 'char-1';
        await config.loadSettings();

        expect(config.getSetting(KEY)).toBe(true);
        expect(Notification.requestPermission).not.toHaveBeenCalled();

        config.setSetting(KEY, false);
        expect(Notification.requestPermission).not.toHaveBeenCalled();

        config.setSetting(KEY, true);
        expect(Notification.requestPermission).toHaveBeenCalledTimes(1);
    });
});
