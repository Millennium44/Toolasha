/**
 * Settings data an older build wrote with Iron Cow Mode on holds the mode's values for settings the mode has since
 * released. Nothing that reads such data may put them over the player's own, and a choice made since must still count.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({ store: new Map(), failUpdates: false }));

vi.mock('../../core/storage.js', () => {
    const copy = (value) => (value === undefined ? undefined : structuredClone(value));
    const get = async (key, _store, fallback = null) => copy(world.store.get(key)) ?? fallback;
    const set = async (key, value) => {
        world.store.set(key, copy(value));
        return true;
    };
    return {
        default: {
            damagedRecords: () => [],
            parseJSON: (raw, _key, fallback = null) => raw ?? fallback,
            tryGet: async (key) => ({ found: world.store.get(key) != null, value: copy(world.store.get(key)) ?? null }),
            get,
            getJSON: get,
            set,
            setJSON: set,
            tryGetAllKeys: async () => [...world.store.keys()],
            delete: async (key) => world.store.delete(key),
            setMany: async (entries) => {
                for (const [key, value] of Object.entries(entries)) world.store.set(key, copy(value));
                return true;
            },
            update: async (key, mutate) => {
                if (world.failUpdates) return null;
                const next = mutate(copy(world.store.get(key)), world.store.has(key));
                if (next !== undefined) world.store.set(key, copy(next));
                return { written: next !== undefined, value: copy(world.store.get(key)) };
            },
        },
    };
});

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterName: () => 'char1',
        getCurrentCharacterGameMode: () => 'ironcow',
        on() {},
        off() {},
    },
}));

const { default: config } = await import('../../core/config.js');
const { default: settingsStorage } = await import('../../core/settings-storage.js');
const { default: mode, IRON_COW_SETTINGS, ownValuesOfCopied, ironCowOwnSince } = await import('./iron-cow-mode.js');
const { loadBulkSnapshot, saveBulkSnapshot } = await import('./setting-presets.js');
const { planReturn } = await import('./settings-history-dialog.js');

const MAP = 'script_settingsMap_char1';
const SNAPSHOT = 'toolasha_ironCowSnapshot_char1';
const BULK = 'toolasha_allOffSnapshot_char1';
const RELEASED = ['networth', 'invWorth', 'itemTooltip_prices'];
const box = (id, isTrue) => ({ id, type: 'checkbox', isTrue });
const values = () => Object.fromEntries(RELEASED.map((id) => [id, config.getSetting(id)]));
const all = (value) => Object.fromEntries(RELEASED.map((id) => [id, value]));

async function load(stored = {}) {
    for (const [key, value] of Object.entries(stored)) world.store.set(key, value);
    settingsStorage.setCharacterId('char1', 'char1');
    config.clearSettingsCache();
    config.settingChangeCallbacks = {};
    mode._offOwnChange.length = 0;
    await config.loadSettings();
}

const save = async () => {
    await settingsStorage.whenSaved();
    await config.saveSettings();
};

beforeEach(() => {
    world.store = new Map();
    world.failUpdates = false;
});

describe.each([
    // An older build: every released setting forced off, its original only in the mode's snapshot
    { build: 'an older build', copied: true, restored: true, returned: [], marked: false },
    // This one: one released setting turned off in the mode by the player, the rest on
    {
        build: 'this build',
        copied: { networth: false, invWorth: true, itemTooltip_prices: true },
        restored: { networth: false, invWorth: false, itemTooltip_prices: false },
        returned: RELEASED,
        marked: true,
    },
])('data written by $build with the mode on', ({ copied, restored, returned, marked }) => {
    const old = !marked;
    const expected = (value) => (typeof value === 'boolean' ? all(value) : value);

    test('copying from that character gives its player own values', async () => {
        const source = { ironCow_enabled: box('ironCow_enabled', true) };
        for (const id of RELEASED) source[id] = box(id, !old && id !== 'networth');
        const snapshot = old ? Object.fromEntries(RELEASED.map((id) => [id, { type: 'checkbox', value: true }])) : {};
        await load({ script_settingsMap_char2: source, toolasha_ironCowSnapshot_char2: snapshot });
        // A market character with these on
        for (const id of RELEASED) config.setSetting(id, true);
        await save();

        expect((await config.copySettingsFromCharacter('char2', IRON_COW_SETTINGS, ownValuesOfCopied)).success).toBe(
            true
        );
        expect(values()).toEqual(expected(copied));
    });

    test('Restore after a preset leaves the returned settings alone', async () => {
        await load();
        config.setSetting('ironCow_enabled', true);
        for (const id of RELEASED) config.setSetting(id, false);
        if (old) world.store.set(BULK, { ...all(false), __id: 'a' });
        else await saveBulkSnapshot();

        const snapshot = await loadBulkSnapshot();
        for (const id of RELEASED) config.setSetting(id, true);
        for (const id of RELEASED) if (id in snapshot) config.setSetting(id, snapshot[id]);
        expect(values()).toEqual(expected(restored));
    });

    test('going back to a history copy', async () => {
        await load();
        for (const id of RELEASED) config.setSetting(id, true);
        // Records the release moment
        await mode.reconcile();
        const since = await ironCowOwnSince('char1');
        const copy = { at: old ? since - 1000 : since, values: { ironCow_enabled: true, ...all(false) } };

        expect(
            planReturn(copy, since)
                .changes.map((change) => change.id)
                .sort()
        ).toEqual([...returned].sort());
    });
});

test('a leftover snapshot with released originals gives them back when the mode is turned on again', async () => {
    const snapshot = Object.fromEntries(RELEASED.map((id) => [id, { type: 'checkbox', value: true }]));
    await load({ [MAP]: Object.fromEntries(RELEASED.map((id) => [id, box(id, false)])), [SNAPSHOT]: snapshot });

    expect(await mode.enable()).toBe(true);
    await save();
    expect(values()).toEqual(all(true));
    expect(Object.keys(world.store.get(SNAPSHOT))).not.toContain('networth');
});

test('a released entry is dropped once the player changes the setting, even after a failed write', async () => {
    await load({
        [MAP]: { ironCow_enabled: box('ironCow_enabled', true), networth: box('networth', false) },
        [SNAPSHOT]: { networth: { type: 'checkbox', value: true } },
    });
    world.failUpdates = true;
    await mode.reconcile();
    const change = async (value) => {
        config.setSetting('networth', value);
        await save();
        await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await change(false);
    expect(world.store.get(SNAPSHOT).networth).toBeDefined();

    world.failUpdates = false;
    await change(true);
    await change(false);
    expect(world.store.get(SNAPSHOT).networth).toBeUndefined();
});
