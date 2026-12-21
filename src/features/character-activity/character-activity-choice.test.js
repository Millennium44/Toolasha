/**
 * Whether character select shows the activity status is one device-wide choice: the same on every character, and
 * whatever the mirrored record says. Runs the real config, settings storage, collector and sync fold over a fake
 * IndexedDB, one per device.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

const game = vi.hoisted(() => ({ characterId: '1' }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterName: () => `Char ${game.characterId}`,
        on: () => {},
        off: () => {},
    },
}));

const { default: storage } = await import('../../core/storage.js');
const { default: config } = await import('../../core/config.js');
const { default: settingsStorage } = await import('../../core/settings-storage.js');
const { default: collector } = await import('./character-activity-collector.js');
const { loadAccountPreferences } = await import('./character-activity-storage.js');
const { mergeForUpload } = await import('../sync/sync-payload.js');

const STATUS = 'characterSelect_activityStatus';
const SHARED_KEY = 'script_settingsMap_shared';
const FLAG_KEY = 'settings_shared_scope_v4';
const T0 = Date.parse('2026-12-21T12:00:00Z');
const HOUR = 3_600_000;
const mapKey = (id) => `script_settingsMap_${id}`;
const checkbox = (id, isTrue) => ({ id, type: 'checkbox', isTrue });

const device = (initial = {}) => createFakeDb(initial);
const use = (dev) => {
    storage.db = dev.db;
};
const run = async (promise) => {
    let done = false;
    const settled = promise.finally(() => (done = true));
    settled.catch(() => {});
    for (let i = 0; i < 400 && !done; i++) await vi.advanceTimersByTimeAsync(20);
    return settled;
};
/** Two characters as a build where the setting was per character left them */
const old = (first, second) => ({
    known_character_ids: [
        { id: '1', name: 'Char 1' },
        { id: '2', name: 'Char 2' },
    ],
    settings_shared_scope_v3: true,
    [mapKey('1')]: { [STATUS]: checkbox(STATUS, first), networth: checkbox('networth', true) },
    [mapKey('2')]: { [STATUS]: checkbox(STATUS, second), networth: checkbox('networth', true) },
});
/** Log a character in, and let the collector mirror as it does on every queue update */
const open = async (id) => {
    game.characterId = id;
    config.clearSettingsCache();
    await run(config.loadSettings());
    await mirror();
};
const mirror = async () => {
    const saved = collector.mirrorAccountPreferences();
    await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 40);
    await saved;
};
/** The player presses a switch on the open character */
const press = async (id, value) => {
    config.setSetting(id, value);
    await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 200);
};
const shown = async () => (await run(loadAccountPreferences())).enabled;
const switchOn = async (id) => {
    await open(id);
    return config.getSetting(STATUS);
};
const payload = (dev) => {
    const stores = { settings: {}, characterActivityStatus: {} };
    for (const [key, value] of dev.data) {
        stores[key === 'accountPreferences' ? 'characterActivityStatus' : 'settings'][key] = value;
    }
    return JSON.stringify({ formatVersion: 1, syncScope: 'everything', stores });
};
/** The sync's own fold of the two copies, written to `dev` */
const pull = (dev, incoming) => {
    const { text } = mergeForUpload(payload(dev), payload(incoming), null);
    for (const store of Object.values(JSON.parse(text).stores)) {
        for (const [key, value] of Object.entries(store)) dev.data.set(key, value);
    }
};

beforeEach(() => {
    vi.useFakeTimers();
    // Node's Web Locks are shared by every test thread, so a settings save would wait on another file's
    vi.stubGlobal('navigator', {});
    vi.setSystemTime(T0);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    storage.cleanupPendingWrites();
    game.characterId = '1';
});
afterEach(() => {
    storage.cleanupPendingWrites();
    config.clearSettingsCache();
    vi.clearAllTimers();
    storage.db = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('one choice for the account', () => {
    test('off on one character stays off after opening another left on the default, and reads off on both', async () => {
        use(device(old(true, true)));
        await open('1');
        await press(STATUS, false);
        expect(await shown()).toBe(false);
        expect(await switchOn('2')).toBe(false);
        expect(await shown()).toBe(false);
        expect(await switchOn('1')).toBe(false);
        expect(await shown()).toBe(false);
    });

    test('either character turns it on and off, and one press is enough', async () => {
        use(device(old(true, true)));
        await open('1');
        await press(STATUS, false);
        await open('2');
        await press(STATUS, true);
        expect(await shown()).toBe(true);
        expect(await switchOn('1')).toBe(true);
        await press(STATUS, false);
        expect(await shown()).toBe(false);
        expect(await switchOn('2')).toBe(false);
    });

    test('the mirror takes the shared value, and the date format stays the last character’s', async () => {
        const dev = device(old(true, true));
        use(dev);
        await open('1');
        await press(STATUS, false);
        config.setSettingValue('market_listingDateFormat', 'DD-MM');
        await mirror();
        expect(dev.data.get('accountPreferences')).toMatchObject({ enabled: false, dateFormat: 'DD-MM' });
        await open('2');
        expect(dev.data.get('accountPreferences')).toMatchObject({ enabled: false, dateFormat: 'MM-DD' });
        expect(await run(loadAccountPreferences())).toMatchObject({ enabled: false, dateFormat: 'MM-DD' });
    });

    test('Reset puts it back on for every character', async () => {
        use(device(old(false, true)));
        await open('1');
        await run(settingsStorage.resetToDefaults());
        await run(config.resetToDefaults());
        expect(await shown()).toBe(true);
        expect(await switchOn('2')).toBe(true);
    });

    test('copying a character’s whole map does not carry a stale copy over the shared value', async () => {
        use(device(old(true, true)));
        await open('1');
        await press(STATUS, false);
        await open('2');
        await press(STATUS, true);
        // Character 1's own map still holds the old off
        await run(settingsStorage.copySettingsFromCharacter('1'));
        expect(await switchOn('2')).toBe(true);
        expect(await shown()).toBe(true);
    });
});

describe('the carry-over from the per-character copies', () => {
    test.each([
        ['the character opened first', false, true],
        ['the other character', true, false],
    ])('an off on %s wins over an untouched default', async (_name, first, second) => {
        const dev = device(old(first, second));
        use(dev);
        expect(await switchOn('1')).toBe(false);
        expect(await switchOn('2')).toBe(false);
        expect(await shown()).toBe(false);
        expect(dev.data.get(FLAG_KEY)).toBe(true);
        // Copied, never moved: an older build beside this one still finds its own
        expect(dev.data.get(mapKey('2'))[STATUS].isTrue).toBe(second);
    });

    test('before any character has loaded, the mirror answers', async () => {
        const dev = device({ ...old(false, true), accountPreferences: { enabled: false } });
        use(dev);
        expect(await shown()).toBe(false);
        dev.data.set('accountPreferences', { enabled: true });
        expect(await shown()).toBe(true);
        dev.data.delete('accountPreferences');
        expect(await shown()).toBe(true);
    });

    test('on everywhere stores nothing, and the mirror follows', async () => {
        const dev = device({ ...old(true, true), accountPreferences: { enabled: false } });
        use(dev);
        expect(await switchOn('1')).toBe(true);
        expect(dev.data.get(SHARED_KEY)?.[STATUS]).toBeUndefined();
        expect(await shown()).toBe(true);
    });
});

describe('reads that fail', () => {
    test('a shared map that cannot be read leaves the mirror to answer, never the default', async () => {
        const dev = device(old(true, true));
        use(dev);
        await open('1');
        await press(STATUS, false);
        await mirror();
        const real = storage.tryGet.bind(storage);
        vi.spyOn(storage, 'tryGet').mockImplementation((key, store) =>
            key === SHARED_KEY ? Promise.resolve(null) : real(key, store)
        );
        expect(await shown()).toBe(false);
        // A mirror write now keeps what this tab read last
        await mirror();
        expect(dev.data.get('accountPreferences').enabled).toBe(false);
    });

    test('saving the dates while the setting reads off does not write that into the mirror’s own fields', async () => {
        const dev = device({ ...old(true, true), accountPreferences: { enabled: true } });
        dev.data.set(SHARED_KEY, { [STATUS]: checkbox(STATUS, false) });
        use(dev);
        const { saveAccountPreferences } = await import('./character-activity-storage.js');
        const saved = saveAccountPreferences({ dateFormat: 'DD-MM' });
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 40);
        await saved;
        expect(dev.data.get('accountPreferences')).toMatchObject({ enabled: true, dateFormat: 'DD-MM' });
    });
});

describe('two devices', () => {
    test('a pull from a device where it was never touched does not flip it, on either device', async () => {
        const desk = device(old(true, true));
        const phone = device(old(true, true));
        use(desk);
        await open('1');
        await press(STATUS, false);
        vi.setSystemTime(T0 + HOUR);
        use(phone);
        await open('2');
        pull(desk, phone);
        // The mirror carries no stamp, so the phone's copy lands
        expect(desk.data.get('accountPreferences').enabled).toBe(true);
        use(desk);
        expect(await shown()).toBe(false);
        expect(await switchOn('2')).toBe(false);
        pull(phone, desk);
        use(phone);
        expect(await switchOn('2')).toBe(false);
        expect(await shown()).toBe(false);
    });

    test('the later of two choices wins whichever way the pull goes', async () => {
        const desk = device(old(true, true));
        const phone = device(old(true, true));
        use(phone);
        await open('1');
        await press(STATUS, false);
        vi.setSystemTime(T0 + HOUR);
        use(desk);
        await open('2');
        await press(STATUS, false);
        await press(STATUS, true);
        pull(desk, phone);
        use(desk);
        expect(await shown()).toBe(true);
        pull(phone, desk);
        use(phone);
        expect(await shown()).toBe(true);
    });

    test('an off carried over does not beat a choice made on the other device', async () => {
        const desk = device(old(false, true));
        const phone = device(old(true, true));
        use(desk);
        await open('1');
        use(phone);
        await open('1');
        await press(STATUS, false);
        await press(STATUS, true);
        pull(phone, desk);
        expect(await shown()).toBe(true);
    });
});

describe('an older build beside this one', () => {
    test('its writes to its own copy and to the mirror leave the shared choice alone', async () => {
        const dev = device(old(true, true));
        use(dev);
        await open('1');
        await press(STATUS, false);
        // It knows the setting only per character, and saves shared entries for the ids it knows
        dev.data.set(mapKey('2'), { ...dev.data.get(mapKey('2')), [STATUS]: checkbox(STATUS, true) });
        dev.data.set(SHARED_KEY, { ...dev.data.get(SHARED_KEY), updateCheck: checkbox('updateCheck', false) });
        dev.data.set('accountPreferences', { ...dev.data.get('accountPreferences'), enabled: true });
        expect(await shown()).toBe(false);
        expect(await switchOn('2')).toBe(false);
    });
});

describe('character select is the first screen of the page', () => {
    test('the choice waits for the database to open instead of answering with the default', async () => {
        const dev = device({ [SHARED_KEY]: { [STATUS]: checkbox(STATUS, false) } });
        const ready = storage.ready;
        let opened;
        storage.ready = new Promise((resolve) => (opened = resolve));
        storage.db = null;
        try {
            const answer = loadAccountPreferences();
            await vi.advanceTimersByTimeAsync(500);
            use(dev);
            opened(true);

            expect((await run(answer)).enabled).toBe(false);
        } finally {
            storage.ready = ready;
        }
    });
});
