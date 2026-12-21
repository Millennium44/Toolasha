/** @vitest-environment happy-dom
 *
 * A notice held for the digest is judged against the switches as they stand when it goes out. These run
 * against the real config and its real setter, so the answer is the one the settings panel would give.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ toasts: [], listeners: new Map() }));

vi.mock('../../core/storage.js', () => ({
    default: { tryGet: async () => ({ found: false }), set: () => {}, isRestorePending: () => false },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: vi.fn(), off: vi.fn(), onSocketEvent: vi.fn(), offSocketEvent: vi.fn() },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char-1',
        getCurrentCharacterName: () => 'TestChar',
        rememberAutoReloadPreference: () => {},
        on: (event, handler) => world.listeners.set(event, [...(world.listeners.get(event) || []), handler]),
    },
}));
vi.mock('../../core/settings-storage.js', async () => {
    const { settingsGroups } = await import('../../core/settings-schema.js');
    const build = () => {
        const map = {};
        for (const group of Object.values(settingsGroups)) {
            for (const [id, def] of Object.entries(group.settings)) {
                map[id] =
                    typeof def.default === 'boolean' ? { id, isTrue: def.default } : { id, value: def.default ?? '' };
            }
        }
        return map;
    };
    return {
        default: {
            lastLoadReadable: true,
            SAVE_ALL_KEYS: Symbol('saveAll'),
            saveSettings: async () => {},
            loadSettings: async () => build(),
            buildDefaults: build,
            setCharacterId: () => {},
            getCharacterStorageKey: () => 'key',
        },
    };
});
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true, on: () => {} } }));
vi.mock('../../utils/toast.js', () => ({
    showToast: (message) => {
        world.toasts.push(message);
        return {};
    },
}));
vi.mock('./notice-log.js', () => ({ appendNotice: vi.fn() }));

const { default: config } = await import('../../core/config.js');
const { default: notificationService } = await import('./notification-service.js');

/** Hold one notice under `setting`, in a category the default digest takes */
function hold(setting, key = 'market-listing-filled') {
    const result = notificationService.notify(key, 'something happened', { setting });
    expect(result.reason).toBe('digested');
}

/** The two ways a held summary goes out */
const PATHS = {
    timer: () => vi.advanceTimersByTime(16 * 60_000),
    'character switch': () => {
        for (const handler of world.listeners.get('character_switching')) handler({});
    },
};

describe.each(Object.entries(PATHS))('held notices, flushed by the %s', (_name, flush) => {
    beforeEach(async () => {
        vi.useFakeTimers();
        notificationService.reset();
        world.toasts.length = 0;
        await config.loadSettings();
        config.setSetting('notifications_digestEnabled', true);
    });

    test.each([
        ['notifications_consumableLow', 'drinkTimer'],
        ['notifications_trialStarting', 'guildTrialsInfo'],
        ['notifications_trialResults', 'guildTrialsInfo'],
        ['notifications_priceTargetReached', 'market_pooledHistory'],
        // Two levels up
        ['notifications_trialStartLeadMinutes', 'guildTrialsInfo'],
    ])('%s is dropped once %s is turned off', (own, parent) => {
        config.setSetting(parent, true);
        config.setSetting(own, true);
        hold(own);
        config.setSetting(parent, false);

        flush();

        expect(world.toasts).toEqual([]);
    });

    test.each(['notifications_marketListingFilled', 'notifications_otherCharacterIdle'])(
        '%s turned off itself is dropped',
        (own) => {
            config.setSetting(own, true);
            hold(own);
            config.setSetting(own, false);

            flush();

            expect(world.toasts).toEqual([]);
        }
    );

    // drinkTimer and guildTrialsInfo are on by default and are left alone; pooled history is not
    test.each([
        ['notifications_marketListingFilled', null],
        ['notifications_consumableLow', null],
        ['notifications_trialResults', null],
        ['notifications_priceTargetReached', 'market_pooledHistory'],
    ])('%s with every switch on is sent', (own, parent) => {
        if (parent) config.setSetting(parent, true);
        config.setSetting(own, true);
        hold(own);

        flush();

        expect(world.toasts).toHaveLength(1);
    });

    test('a setting the schema does not have is sent', () => {
        hold('notifications_notInTheSchema');

        flush();

        expect(world.toasts).toHaveLength(1);
    });

    test('nothing is judged while the settings are not in hand', () => {
        config.setSetting('notifications_marketListingFilled', true);
        hold('notifications_marketListingFilled');
        config.clearSettingsCache();

        flush();

        expect(world.toasts).toHaveLength(1);
        clearTimeout(config._reloadWatchdog);
    });
});
