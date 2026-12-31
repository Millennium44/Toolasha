/**
 * Tests for SettingsStorage import character matching
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const stored = new Map();
/** When set, every read answers "could not be made" and every write is refused */
const outage = { on: false };
/** Records the fake storage reports as damaged on disk (`storage.damagedRecords()`), `{store, key}` */
const damaged = { list: [] };

vi.mock('./storage.js', () => ({
    default: {
        getJSON: vi.fn((key, _area, defaultValue) =>
            Promise.resolve(outage.on ? defaultValue : (stored.get(`json:${key}`) ?? defaultValue))
        ),
        parseJSON: vi.fn((raw, _key, defaultValue) => (raw == null ? defaultValue : raw)),
        setJSON: vi.fn((key, value) => {
            if (outage.on) return Promise.resolve(false);
            stored.set(`json:${key}`, value);
            return Promise.resolve();
        }),
        // One transaction: every key lands, or (in an outage / a refused key) none does
        setMany: vi.fn((entries) => {
            if (outage.on) return Promise.resolve(false);
            for (const [key, value] of Object.entries(entries)) stored.set(`json:${key}`, value);
            return Promise.resolve(true);
        }),
        get: vi.fn((key, _area, defaultValue) =>
            Promise.resolve(outage.on ? defaultValue : (stored.get(key) ?? defaultValue))
        ),
        tryGet: vi.fn((key) => {
            if (outage.on) return Promise.resolve(null);
            const value = stored.get(`json:${key}`) ?? stored.get(key);
            return Promise.resolve(value != null ? { found: true, value } : { found: false, value: null });
        }),
        // One transaction: a snapshot of every key, or null in an outage
        tryGetMany: vi.fn((keys) => {
            if (outage.on) return Promise.resolve(null);
            return Promise.resolve(
                new Map(
                    keys.map((key) => {
                        const value = stored.get(`json:${key}`) ?? stored.get(key);
                        return [key, value != null ? { found: true, value } : { found: false, value: null }];
                    })
                )
            );
        }),
        set: vi.fn((key, value) => {
            if (outage.on) return Promise.resolve(false);
            stored.set(key, value);
            return Promise.resolve();
        }),
        delete: vi.fn((key) => {
            if (outage.on) return Promise.resolve(false);
            stored.delete(`json:${key}`);
            stored.delete(key);
            return Promise.resolve(true);
        }),
        getAll: vi.fn(() => Promise.resolve({})),
        damagedRecords: vi.fn(() => damaged.list.map((entry) => ({ ...entry }))),
        tryGetAllKeys: vi.fn(() =>
            Promise.resolve(
                outage.on ? null : [...stored.keys()].map((key) => (key.startsWith('json:') ? key.slice(5) : key))
            )
        ),
    },
}));

vi.mock('./data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'alice',
        getCurrentCharacterName: () => 'Alice',
    },
}));

const { default: settingsStorage } = await import('./settings-storage.js');
const { default: storage } = await import('./storage.js');
// The real config, over the real settings storage: the two-client regression
// below is only a regression end to end, where config decides what it changed
// and storage decides what it writes.
const { default: config } = await import('./config.js');

/**
 * Every key migration's `once` id, in schema order — what the per-character
 * record holds once a load has evaluated the whole batch.
 */
const ALL_MIGRATIONS = [
    'actionBarTimeDisplay',
    'queueCompletionTimeStyleRename',
    'patientTickSides',
    'labyrinthSimBudget',
    'timeValueGoldPerHour',
    'marketListingAge',
    'inventoryValueBadges',
];

/**
 * Refuse the next write of a character's settings map, and only that.
 *
 * A load writes several things — the migration record, the rewrite flags — so
 * "refuse the first setJSON" no longer lands on the write a test means.
 *
 * @param {string} key - The character's settings key
 */
function refuseNextMapWrite(key) {
    const passOne = storage.setJSON.getMockImplementation();
    const passMany = storage.setMany.getMockImplementation();
    let refused = false;
    const refuse = () => {
        refused = true;
        return Promise.resolve(false);
    };
    storage.setJSON.mockImplementation((writeKey, ...rest) =>
        !refused && writeKey === key ? refuse() : passOne(writeKey, ...rest)
    );
    // The map and its stamps go in one transaction, so refusing the map refuses both
    storage.setMany.mockImplementation((entries, ...rest) =>
        !refused && Object.hasOwn(entries, key) ? refuse() : passMany(entries, ...rest)
    );
}

/** The listing-age forcing (batch v3) already done, so a test can isolate the migration */
const listingAgeForced = (key) => stored.set(`settings_default_rewrites_v3_${key}`, true);

describe('SettingsStorage.importSettings known-character matching', () => {
    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('skips keys suffixed with another known character id (new object format)', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);

        const result = await settingsStorage.importSettings(
            JSON.stringify({
                script_settingsMap_alice: { some: 'setting' },
                script_settingsMap_bob: { other: 'setting' },
                globalKey: { shared: true },
            })
        );

        expect(result).toEqual({ imported: 2, skipped: 1 });
        expect(stored.has('json:script_settingsMap_alice')).toBe(true);
        expect(stored.has('json:script_settingsMap_bob')).toBe(false);
        expect(stored.has('json:globalKey')).toBe(true);
    });

    test('a key listing that throws or is unavailable does not fail the import', async () => {
        const storage = (await import('./storage.js')).default;
        for (const listing of [() => Promise.reject(new Error('idb gone')), () => Promise.resolve(null)]) {
            stored.clear();
            storage.tryGetAllKeys.mockImplementationOnce(listing);
            const result = await settingsStorage.importSettings(JSON.stringify({ globalKey: { shared: true } }));
            expect(result).toEqual({ imported: 1, skipped: 0 });
            expect(stored.has('json:globalKey')).toBe(true);
        }
    });

    test('skips a removed character whose settings map is still stored locally', async () => {
        stored.set('json:known_character_ids', [{ id: 'alice', name: 'Alice' }]);
        stored.set('json:script_settingsMap_30404', { newer: 'setting' });

        const result = await settingsStorage.importSettings(
            JSON.stringify({ script_settingsMap_30404: { stale: 'setting' } })
        );

        expect(result).toEqual({ imported: 0, skipped: 1 });
        expect(stored.get('json:script_settingsMap_30404')).toEqual({ newer: 'setting' });
    });

    test('recognises known characters listed in the imported payload itself', async () => {
        const result = await settingsStorage.importSettings(
            JSON.stringify({
                known_character_ids: [
                    { id: 'alice', name: 'Alice' },
                    { id: 'carol', name: 'Carol' },
                ],
                script_settingsMap_carol: { other: 'setting' },
            })
        );

        expect(result.skipped).toBe(1);
        expect(stored.has('json:script_settingsMap_carol')).toBe(false);
    });

    test('handles legacy plain-id known-character arrays in imported payloads', async () => {
        const result = await settingsStorage.importSettings(
            JSON.stringify({
                known_character_ids: ['alice', 'dave'],
                script_settingsMap_dave: { other: 'setting' },
            })
        );

        expect(result.skipped).toBe(1);
        expect(stored.has('json:script_settingsMap_dave')).toBe(false);
    });

    // The full-backup file sits beside the settings export, and both are .json.
    // Fed to Import Settings, its top-level keys were written as settings —
    // `stores` being the entire database under one key in the settings store —
    // and the import reported success.
    test('refuses a full backup file instead of writing its top-level keys as settings', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const result = await settingsStorage.importSettings(
            JSON.stringify({
                formatVersion: 1,
                exportedAt: '2026-10-01T12:00:00.000Z',
                stores: { settings: { script_settingsMap_alice: { some: 'setting' } }, xpHistory: {} },
            })
        );

        expect(result).toBeNull();
        expect([...stored.keys()]).toEqual([]);
        console.error.mockRestore();
    });

    test('refuses a file that is not a key/value map', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await settingsStorage.importSettings(JSON.stringify([{ id: 'x' }]))).toBeNull();
        expect(await settingsStorage.importSettings('null')).toBeNull();
        expect([...stored.keys()]).toEqual([]);
        console.error.mockRestore();
    });

    test('reports failure instead of counting a refused write as imported', async () => {
        refuseNextMapWrite('script_settingsMap_alice');

        const result = await settingsStorage.importSettings(
            JSON.stringify({ script_settingsMap_alice: { some: 'setting' } })
        );

        expect(result).toBeNull();
        expect(stored.has('json:script_settingsMap_alice')).toBe(false);
    });
});

describe('one-time rewrites of superseded schema defaults', () => {
    const KEY = 'script_settingsMap_alice';
    const FLAG = `settings_default_rewrites_v2_${KEY}`;

    /** A saved map holding the old defaults, as an existing user's would */
    const oldDefaults = () => ({
        labyrinthLiveCombatSim: { id: 'labyrinthLiveCombatSim', type: 'checkbox', isTrue: true },
        labyrinthPathUnknownMode: { id: 'labyrinthPathUnknownMode', type: 'select', value: 'clearable' },
    });

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('an existing user sitting on the old defaults is moved to the new ones', async () => {
        stored.set(`json:${KEY}`, oldDefaults());

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthLiveCombatSim.isTrue).toBe(false);
        expect(settings.labyrinthPathUnknownMode.value).toBe('shroud');
        // and it is persisted, not just applied in memory
        expect(stored.get(`json:${KEY}`).labyrinthLiveCombatSim.isTrue).toBe(false);
        expect(stored.get(`json:${KEY}`).labyrinthPathUnknownMode.value).toBe('shroud');
    });

    test('a value that was never the old default is left alone', async () => {
        stored.set(`json:${KEY}`, {
            labyrinthLiveCombatSim: { id: 'labyrinthLiveCombatSim', type: 'checkbox', isTrue: false },
            labyrinthPathUnknownMode: { id: 'labyrinthPathUnknownMode', type: 'select', value: 'avoid' },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthPathUnknownMode.value).toBe('avoid');
    });

    test('re-choosing the old value after the rewrite keeps it — this runs once', async () => {
        stored.set(`json:${KEY}`, oldDefaults());
        await settingsStorage.loadSettings();

        // The user goes back to the old values on purpose
        stored.set(`json:${KEY}`, oldDefaults());
        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthLiveCombatSim.isTrue).toBe(true);
        expect(settings.labyrinthPathUnknownMode.value).toBe('clearable');
    });

    test('a fresh install gets the new defaults and is flagged, so it is never revisited', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthLiveCombatSim.isTrue).toBe(false);
        expect(settings.labyrinthPathUnknownMode.value).toBe('shroud');
    });

    test('a rewrite that fails to save leaves the flag unset, so the next load tries again', async () => {
        stored.set(`json:${KEY}`, oldDefaults());
        // storage.setJSON answers a refused or failed write with false rather than throwing
        refuseNextMapWrite(KEY);

        const settings = await settingsStorage.loadSettings();

        // The in-memory settings are rewritten regardless...
        expect(settings.labyrinthLiveCombatSim.isTrue).toBe(false);
        expect(settings.labyrinthPathUnknownMode.value).toBe('shroud');
        // ...but the refused write never landed, and the flag was not set
        expect(stored.get(`json:${KEY}`).labyrinthLiveCombatSim.isTrue).toBe(true);
        expect(stored.get(`json:${KEY}`).labyrinthPathUnknownMode.value).toBe('clearable');
        expect(stored.get(FLAG)).toBeUndefined();

        const reloaded = await settingsStorage.loadSettings();

        expect(reloaded.labyrinthLiveCombatSim.isTrue).toBe(false);
        expect(reloaded.labyrinthPathUnknownMode.value).toBe('shroud');
        expect(stored.get(`json:${KEY}`).labyrinthLiveCombatSim.isTrue).toBe(false);
        expect(stored.get(`json:${KEY}`).labyrinthPathUnknownMode.value).toBe('shroud');
    });
});

describe('one-time rewrite of the inert enhanceSim_baseItemCraftingCost default', () => {
    // Unlike the labyrinth entries above, this key's stored `false` was never
    // a real choice: its only reader used to ignore storage entirely (see
    // config.js's isFeatureEnabled and the comment beside this entry in
    // settings-storage.js), so a stored `false` — however it got there — was
    // inert. The maintainer explicitly overrode the "changed defaults are
    // new-installs-only" rule for this one key.
    const KEY = 'script_settingsMap_alice';
    const FLAG = `settings_default_rewrites_v2_${KEY}`;

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('an existing user sitting on the old inert false is moved to true', async () => {
        stored.set(`json:${KEY}`, {
            enhanceSim_baseItemCraftingCost: { id: 'enhanceSim_baseItemCraftingCost', type: 'checkbox', isTrue: false },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.enhanceSim_baseItemCraftingCost.isTrue).toBe(true);
        // and it is persisted, not just applied in memory
        expect(stored.get(`json:${KEY}`).enhanceSim_baseItemCraftingCost.isTrue).toBe(true);
    });

    test('runs once: re-storing false after the rewrite is not touched again', async () => {
        stored.set(`json:${KEY}`, {
            enhanceSim_baseItemCraftingCost: { id: 'enhanceSim_baseItemCraftingCost', type: 'checkbox', isTrue: false },
        });
        await settingsStorage.loadSettings();

        // The user (or something else) sets it back to false after the flag is set
        stored.set(`json:${KEY}`, {
            enhanceSim_baseItemCraftingCost: { id: 'enhanceSim_baseItemCraftingCost', type: 'checkbox', isTrue: false },
        });
        const settings = await settingsStorage.loadSettings();

        expect(settings.enhanceSim_baseItemCraftingCost.isTrue).toBe(false);
    });

    test('a rewrite that fails to save leaves the flag unset, so the next load tries again', async () => {
        stored.set(`json:${KEY}`, {
            enhanceSim_baseItemCraftingCost: { id: 'enhanceSim_baseItemCraftingCost', type: 'checkbox', isTrue: false },
        });
        refuseNextMapWrite(KEY);

        const settings = await settingsStorage.loadSettings();

        expect(settings.enhanceSim_baseItemCraftingCost.isTrue).toBe(true);
        expect(stored.get(`json:${KEY}`).enhanceSim_baseItemCraftingCost.isTrue).toBe(false);
        expect(stored.get(FLAG)).toBeUndefined();

        const reloaded = await settingsStorage.loadSettings();

        expect(reloaded.enhanceSim_baseItemCraftingCost.isTrue).toBe(true);
        expect(stored.get(`json:${KEY}`).enhanceSim_baseItemCraftingCost.isTrue).toBe(true);
    });

    test('a fresh install is untouched (already at the new default)', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.enhanceSim_baseItemCraftingCost.isTrue).toBe(true);
    });
});

describe('one-time migration of action and queue time display choices', () => {
    const KEY = 'script_settingsMap_alice';
    const STATE = `json:settings_key_migrations_applied_${KEY}`;

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test.each([
        [true, 'both'],
        [false, 'none'],
    ])('the old action-bar checkbox value %s becomes %s and is persisted as a select', async (isTrue, expected) => {
        stored.set(`json:${KEY}`, {
            actionBar_showTimeRemaining: {
                id: 'actionBar_showTimeRemaining',
                type: 'checkbox',
                isTrue,
            },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.actionBar_showTimeRemaining.value).toBe(expected);
        expect(settings.actionBar_showTimeRemaining).not.toHaveProperty('isTrue');
        expect(stored.get(`json:${KEY}`).actionBar_showTimeRemaining).toEqual({
            id: 'actionBar_showTimeRemaining',
            type: 'select',
            value: expected,
        });
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('a select value already chosen by a newer build is never overwritten', async () => {
        stored.set(`json:${KEY}`, {
            actionBar_showTimeRemaining: {
                id: 'actionBar_showTimeRemaining',
                type: 'select',
                value: 'absolute',
            },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.actionBar_showTimeRemaining.value).toBe('absolute');
    });

    test.each([
        [false, 'none'],
        [true, 'both'],
    ])('an older build writing the checkbox %s after the migration ran is read as %s', async (isTrue, expected) => {
        // The migration record says this map was converted; an older build
        // loaded on the same profile (or synced from another device) then
        // wrote its own checkbox shape over the select
        stored.set(STATE, ALL_MIGRATIONS);
        stored.set(`json:${KEY}`, {
            actionBar_showTimeRemaining: { id: 'actionBar_showTimeRemaining', type: 'checkbox', isTrue },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.actionBar_showTimeRemaining.value).toBe(expected);
        expect(settings.actionBar_showTimeRemaining).not.toHaveProperty('isTrue');
    });

    test('a choice made after an older build wrote the checkbox survives a reload', async () => {
        stored.set(STATE, ALL_MIGRATIONS);
        stored.set(`json:${KEY}`, {
            actionBar_showTimeRemaining: { id: 'actionBar_showTimeRemaining', type: 'checkbox', isTrue: false },
        });
        config.settingsMap = {};
        config._dirtyKeys = new Set();
        config.characterSettingsLoaded = false;
        await config.loadSettings();

        config.setSettingValue('actionBar_showTimeRemaining', 'relative');
        await new Promise((resolve) => setTimeout(resolve, 0));
        const reloaded = await settingsStorage.loadSettings();

        expect(reloaded.actionBar_showTimeRemaining.value).toBe('relative');
    });

    test('the short-lived upstream queue key is carried to the Action Queue key', async () => {
        stored.set(`json:${KEY}`, {
            actionBar_completionTimeStyle: {
                id: 'actionBar_completionTimeStyle',
                type: 'select',
                value: 'relative',
            },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.actionQueue_completionTimeStyle.value).toBe('relative');
        expect(stored.get(`json:${KEY}`).actionQueue_completionTimeStyle.value).toBe('relative');
        expect(stored.get(`json:${KEY}`).actionBar_completionTimeStyle.value).toBe('relative');
    });

    test('the final Action Queue key wins over the short-lived upstream key', async () => {
        stored.set(`json:${KEY}`, {
            actionBar_completionTimeStyle: {
                id: 'actionBar_completionTimeStyle',
                type: 'select',
                value: 'relative',
            },
            actionQueue_completionTimeStyle: {
                id: 'actionQueue_completionTimeStyle',
                type: 'select',
                value: 'both',
            },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.actionQueue_completionTimeStyle.value).toBe('both');
    });
});

describe('one-time migration of the patient tick to one switch per side', () => {
    const KEY = 'script_settingsMap_alice';
    const STATE = `json:settings_key_migrations_applied_${KEY}`;
    const SIDES = ['profitCalc_patientTickBuy', 'profitCalc_patientTickSell'];

    /** A saved map from before the split, as an existing user's would be */
    const oldTick = (entry) => ({
        profitCalc_patientTick: { id: 'profitCalc_patientTick', type: 'checkbox', ...entry },
    });

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('the old tick on turns both sides on, persisted, and leaves the old entry for older builds', async () => {
        stored.set(`json:${KEY}`, oldTick({ isTrue: true }));

        const settings = await settingsStorage.loadSettings();

        for (const key of SIDES) {
            expect(settings[key].isTrue).toBe(true);
            expect(stored.get(`json:${KEY}`)[key].isTrue).toBe(true);
        }
        expect(stored.get(`json:${KEY}`).profitCalc_patientTick.isTrue).toBe(true);
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('the old checkbox shape that stored its state in .value counts as on', async () => {
        stored.set(`json:${KEY}`, oldTick({ value: true }));

        const settings = await settingsStorage.loadSettings();

        for (const key of SIDES) expect(settings[key].isTrue).toBe(true);
    });

    test('the old tick off leaves both sides off and writes nothing for them', async () => {
        stored.set(`json:${KEY}`, oldTick({ isTrue: false }));

        const settings = await settingsStorage.loadSettings();

        for (const key of SIDES) {
            expect(settings[key].isTrue).toBe(false);
            expect(stored.get(`json:${KEY}`)[key]).toBeUndefined();
        }
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('no old tick at all (a fresh install) leaves both sides off, flagged', async () => {
        const settings = await settingsStorage.loadSettings();

        for (const key of SIDES) expect(settings[key].isTrue).toBe(false);
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('runs once: after the flag is set, the old tick is not carried again', async () => {
        stored.set(`json:${KEY}`, oldTick({ isTrue: true }));
        await settingsStorage.loadSettings();

        // A map carrying the old tick on and no per-side values, after the flag
        stored.set(`json:${KEY}`, oldTick({ isTrue: true }));
        const settings = await settingsStorage.loadSettings();

        for (const key of SIDES) expect(settings[key].isTrue).toBe(false);
    });

    test('a migrated map that fails to save leaves the flag unset, so the next load carries it again', async () => {
        stored.set(`json:${KEY}`, oldTick({ isTrue: true }));
        // Storage answers a refused or failed write with false rather than throwing
        refuseNextMapWrite(KEY);

        const settings = await settingsStorage.loadSettings();

        for (const key of SIDES) expect(settings[key].isTrue).toBe(true);
        expect(stored.get(`json:${KEY}`).profitCalc_patientTickBuy).toBeUndefined();
        expect(stored.get(STATE)).toBeUndefined();

        const reloaded = await settingsStorage.loadSettings();

        for (const key of SIDES) {
            expect(reloaded[key].isTrue).toBe(true);
            expect(stored.get(`json:${KEY}`)[key].isTrue).toBe(true);
        }
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('a side that already has a stored value keeps it', async () => {
        stored.set(`json:${KEY}`, {
            ...oldTick({ isTrue: true }),
            profitCalc_patientTickSell: { id: 'profitCalc_patientTickSell', type: 'checkbox', isTrue: false },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.profitCalc_patientTickBuy.isTrue).toBe(true);
        expect(settings.profitCalc_patientTickSell.isTrue).toBe(false);
    });
});

/**
 * Eleven settings describing how long a labyrinth sim may run became three, and
 * nobody has to re-pick anything. The four per-panel "Uncapped" checkboxes, the
 * two precisions with disagreeing defaults and the three hour ceilings are
 * reconciled on the first load that sees them — see deriveLabyrinthSimBudget
 * for why each rule is the one it is.
 */
describe('one-time merge of the labyrinth sim budget', () => {
    const KEY = 'script_settingsMap_alice';
    const STATE = `json:settings_key_migrations_applied_${KEY}`;

    /** A saved map as an existing user's would be, before the merge */
    const oldBudget = (overrides = {}) => {
        const entry = (id, value) =>
            typeof value === 'boolean' ? { id, type: 'checkbox', isTrue: value } : { id, type: 'number', value };
        const map = {};
        const base = {
            labyrinthTileUncapped: false,
            labyrinthAutomationUncapped: false,
            labyrinthSimUncapped: false,
            labyrinthUpgradeUncapped: false,
            labyrinthSimPrecision: 1,
            labyrinthAutomationSimPrecision: 0,
            labyrinthRecommendSimHours: 3,
            labyrinthSimMaxHours: 24,
            labyrinthUpgradeMaxHours: 24,
            ...overrides,
        };
        for (const [id, value] of Object.entries(base)) map[id] = entry(id, value);
        return map;
    };

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('all four uncaps off keeps the capped rule, which is today’s behaviour', async () => {
        stored.set(`json:${KEY}`, oldBudget());

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimCaps.value).toBe('capped');
        // Nothing was carried, so nothing was written: 'capped' is the schema
        // default the loader already supplies, and writing it over every
        // existing player's map on their first load would be churn for no
        // change in behaviour
        expect(stored.get(`json:${KEY}`).labyrinthSimCaps).toBeUndefined();
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test.each([
        'labyrinthTileUncapped',
        'labyrinthAutomationUncapped',
        'labyrinthSimUncapped',
        'labyrinthUpgradeUncapped',
    ])('%s on its own is enough to mean run-to-precision', async (id) => {
        stored.set(`json:${KEY}`, oldBudget({ [id]: true }));

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimCaps.value).toBe('precision');
    });

    test('several on, with ceilings that disagree, take the most generous ceiling', async () => {
        stored.set(
            `json:${KEY}`,
            oldBudget({
                labyrinthTileUncapped: true,
                labyrinthUpgradeUncapped: true,
                labyrinthRecommendSimHours: 12,
                labyrinthSimMaxHours: 24,
                labyrinthUpgradeMaxHours: 96,
            })
        );

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimCaps.value).toBe('precision');
        // A ceiling is a backstop rather than a target, so taking the largest
        // cannot turn an answer the user gets today into a "(capped)" one
        expect(settings.labyrinthSimMaxHours.value).toBe(96);
        expect(stored.get(`json:${KEY}`).labyrinthSimMaxHours.value).toBe(96);
    });

    test('a precision tuned only on the Automation tab is carried across', async () => {
        // Their one deliberate choice about precision, and the floor map's knob
        // still sitting on its default
        stored.set(`json:${KEY}`, oldBudget({ labyrinthAutomationSimPrecision: 0.5 }));

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimPrecision.value).toBe(0.5);
    });

    test('a precision tuned on both keeps the floor map’s, which governed more surfaces', async () => {
        stored.set(`json:${KEY}`, oldBudget({ labyrinthSimPrecision: 2, labyrinthAutomationSimPrecision: 0.5 }));

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimPrecision.value).toBe(2);
    });

    test('a fresh install gets the schema defaults, with nothing migrated', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimCaps.value).toBe('capped');
        expect(settings.labyrinthSimPrecision.value).toBe(1);
        expect(settings.labyrinthSimMaxHours.value).toBe(24);
        // Nothing was written over the (absent) map, and the flag is set so the
        // merge is never revisited
        expect(stored.get(`json:${KEY}`)).toBeUndefined();
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('runs once: a later change of mind is not undone by the retired keys', async () => {
        stored.set(`json:${KEY}`, oldBudget({ labyrinthTileUncapped: true }));
        await settingsStorage.loadSettings();

        // The user goes back to capped, while the retired uncap still says otherwise
        const map = stored.get(`json:${KEY}`);
        map.labyrinthSimCaps = { id: 'labyrinthSimCaps', type: 'select', value: 'capped' };
        stored.set(`json:${KEY}`, map);

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimCaps.value).toBe('capped');
    });

    test('a merge that fails to save leaves the flag unset, so the next load retries', async () => {
        stored.set(`json:${KEY}`, oldBudget({ labyrinthSimUncapped: true, labyrinthUpgradeMaxHours: 96 }));
        // Storage answers a refused or failed write with false rather than throwing
        refuseNextMapWrite(KEY);

        const settings = await settingsStorage.loadSettings();

        // The in-memory settings are merged regardless...
        expect(settings.labyrinthSimCaps.value).toBe('precision');
        // ...but the refused write never landed, and the flag was not set
        expect(stored.get(`json:${KEY}`).labyrinthSimCaps).toBeUndefined();
        expect(stored.get(STATE)).toBeUndefined();

        const reloaded = await settingsStorage.loadSettings();

        expect(reloaded.labyrinthSimCaps.value).toBe('precision');
        expect(stored.get(`json:${KEY}`).labyrinthSimCaps.value).toBe('precision');
        expect(stored.get(`json:${KEY}`).labyrinthSimMaxHours.value).toBe(96);
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });
});

describe('one-time migration of the three listing-age switches to one choice', () => {
    const KEY = 'script_settingsMap_alice';
    const STATE = `json:settings_key_migrations_applied_${KEY}`;

    /**
     * A saved map from before the merge.
     * @param {boolean} listed - market_showListingAge
     * @param {boolean} topOrder - market_showTopOrderAge
     * @param {boolean} orderBook - market_showEstimatedListingAge
     * @returns {Object} The stored settings map
     */
    const oldAge = (listed, topOrder, orderBook) => ({
        market_showListingAge: { id: 'market_showListingAge', type: 'checkbox', isTrue: listed },
        market_showTopOrderAge: { id: 'market_showTopOrderAge', type: 'checkbox', isTrue: topOrder },
        market_showEstimatedListingAge: {
            id: 'market_showEstimatedListingAge',
            type: 'checkbox',
            isTrue: orderBook,
        },
    });

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    // The migration alone: the v3 rewrite that moves every existing character
    // to 'both' is recorded as done, so these measure what the switches derive
    beforeEach(() => listingAgeForced(KEY));

    test.each([
        [false, false, false, 'off'],
        [true, false, false, 'myListings'],
        [false, true, false, 'myListings'], // The top-order column is a My Listings age column
        [true, true, false, 'myListings'],
        [false, false, true, 'orderBook'],
        [true, false, true, 'both'],
        [false, true, true, 'both'],
        [true, true, true, 'both'],
    ])('listed=%s topOrder=%s orderBook=%s becomes %s', async (listed, topOrder, orderBook, expected) => {
        stored.set(`json:${KEY}`, oldAge(listed, topOrder, orderBook));

        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe(expected);
        expect(stored.get(`json:${KEY}`).market_listingAge.value).toBe(expected);
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('the old entries are left where they are, for an older build on the same profile', async () => {
        stored.set(`json:${KEY}`, oldAge(true, false, false));

        await settingsStorage.loadSettings();

        expect(stored.get(`json:${KEY}`).market_showListingAge.isTrue).toBe(true);
    });

    test('a fresh install writes nothing and keeps the schema default', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('both');
        expect(stored.get(`json:${KEY}`)?.market_listingAge).toBeUndefined();
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('runs once: a later load does not overwrite a re-picked value', async () => {
        stored.set(`json:${KEY}`, oldAge(true, false, true));
        await settingsStorage.loadSettings();

        const map = stored.get(`json:${KEY}`);
        map.market_listingAge = { id: 'market_listingAge', type: 'select', value: 'off' };
        stored.set(`json:${KEY}`, map);

        const settings = await settingsStorage.loadSettings();
        expect(settings.market_listingAge.value).toBe('off');
    });

    test('a refused write leaves the flag unset, so the next load migrates again', async () => {
        stored.set(`json:${KEY}`, oldAge(true, false, true));
        refuseNextMapWrite(KEY);

        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('both');
        expect(stored.get(`json:${KEY}`).market_listingAge).toBeUndefined();
        expect(stored.get(STATE)).toBeUndefined();

        const reloaded = await settingsStorage.loadSettings();

        expect(reloaded.market_listingAge.value).toBe('both');
        expect(stored.get(`json:${KEY}`).market_listingAge.value).toBe('both');
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });
});

describe('one-time migration of the inventory badge switches to one choice', () => {
    const KEY = 'script_settingsMap_alice';
    const STATE = `json:settings_key_migrations_applied_${KEY}`;

    /**
     * A saved map from before the merge.
     * @param {boolean} whenSorting - invSort_showBadges
     * @param {string} onNone - invSort_badgesOnNone ('None' | 'Ask' | 'Bid')
     * @param {boolean} itemPrices - invBadgePrices
     * @returns {Object} The stored settings map
     */
    const oldBadges = (whenSorting, onNone, itemPrices) => ({
        invSort_showBadges: { id: 'invSort_showBadges', type: 'checkbox', isTrue: whenSorting },
        invSort_badgesOnNone: { id: 'invSort_badgesOnNone', type: 'select', value: onNone },
        invBadgePrices: { id: 'invBadgePrices', type: 'checkbox', isTrue: itemPrices },
    });

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test.each([
        [false, 'None', false, 'off'], // 'None' doubled as the off switch
        [true, 'None', false, 'sorting'],
        [false, 'Ask', false, 'alwaysAsk'],
        [false, 'Bid', false, 'alwaysBid'],
        [true, 'Ask', false, 'alwaysAsk'],
        [false, 'None', true, 'prices'],
        // Both badge systems on: the stack value wins, because the category and
        // custom-tab totals add up exactly what it shows
        [true, 'None', true, 'sorting'],
        [false, 'Bid', true, 'alwaysBid'],
    ])('sorting=%s onNone=%s prices=%s becomes %s', async (whenSorting, onNone, itemPrices, expected) => {
        stored.set(`json:${KEY}`, oldBadges(whenSorting, onNone, itemPrices));

        const settings = await settingsStorage.loadSettings();

        expect(settings.inv_valueBadges.value).toBe(expected);
        expect(stored.get(`json:${KEY}`).inv_valueBadges.value).toBe(expected);
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });

    test('a fresh install keeps the schema default and stores nothing', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.inv_valueBadges.value).toBe('sorting');
        expect(stored.get(`json:${KEY}`)?.inv_valueBadges).toBeUndefined();
    });

    test('a refused write leaves the flag unset, so the next load migrates again', async () => {
        stored.set(`json:${KEY}`, oldBadges(true, 'None', false));
        refuseNextMapWrite(KEY);

        const settings = await settingsStorage.loadSettings();

        expect(settings.inv_valueBadges.value).toBe('sorting');
        expect(stored.get(STATE)).toBeUndefined();

        const reloaded = await settingsStorage.loadSettings();

        expect(reloaded.inv_valueBadges.value).toBe('sorting');
        expect(stored.get(STATE)).toEqual(ALL_MIGRATIONS);
    });
});

/**
 * What has already been carried is recorded per migration, not per batch.
 *
 * A single batch flag had to be bumped whenever an entry was added, and the bump
 * re-ran every older entry too. The seeding entries survive that — they stand
 * back from an id that already holds a value — but the reconciling one does not:
 * it overwrites ids that already hold stored values, which is the whole point
 * when several old settings merge into one of their own number, and replaying it
 * puts the retired keys back over a choice the user has since made by hand.
 */
describe('each key migration runs once, however many are added later', () => {
    const KEY = 'script_settingsMap_alice';
    const STATE = `json:settings_key_migrations_applied_${KEY}`;

    const hours = (id, value) => ({ id, type: 'number', value });
    const check = (id, isTrue) => ({ id, type: 'checkbox', isTrue });

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('an entry already applied is not replayed while the rest of the batch runs', async () => {
        // The labyrinth budget was reconciled on an earlier load, and the user
        // has since put the Lab Sim panel's ceiling back to 6 by hand. The
        // retired per-panel ceiling is still in the map — the save paths keep ids
        // the schema no longer names — so replaying the reconcile would take the
        // largest of them and hand back 96.
        stored.set(STATE, ['labyrinthSimBudget']);
        listingAgeForced(KEY); // Measuring the migration, not the v3 forcing over it
        stored.set(`json:${KEY}`, {
            labyrinthSimMaxHours: hours('labyrinthSimMaxHours', 6),
            labyrinthUpgradeMaxHours: hours('labyrinthUpgradeMaxHours', 96),
            market_showListingAge: check('market_showListingAge', true),
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimMaxHours.value).toBe(6);
        expect(stored.get(`json:${KEY}`).labyrinthSimMaxHours.value).toBe(6);
        // ...and an entry that has not run still does
        expect(settings.market_listingAge.value).toBe('myListings');
        // The record is the union of what had run and what has now, in whatever
        // order the two lists meet
        expect(stored.get(STATE)).toEqual(expect.arrayContaining(ALL_MIGRATIONS));
    });

    test('a batch flag from an earlier build counts as that batch having run', async () => {
        stored.set(`settings_key_migrations_v2_${KEY}`, true);
        stored.set(`json:${KEY}`, {
            labyrinthSimMaxHours: hours('labyrinthSimMaxHours', 6),
            labyrinthUpgradeMaxHours: hours('labyrinthUpgradeMaxHours', 96),
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimMaxHours.value).toBe(6);
    });

    test('the first batch flag counts only for the entry that batch had', async () => {
        stored.set(`settings_key_migrations_v1_${KEY}`, true);
        listingAgeForced(KEY); // Measuring the migration, not the v3 forcing over it
        stored.set(`json:${KEY}`, {
            profitCalc_patientTick: check('profitCalc_patientTick', true),
            // Carried under that flag, and switched off by hand afterwards
            profitCalc_patientTickBuy: check('profitCalc_patientTickBuy', false),
            market_showEstimatedListingAge: check('market_showEstimatedListingAge', true),
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.profitCalc_patientTickBuy.isTrue).toBe(false);
        // The entries that batch did not have are carried now
        expect(settings.market_listingAge.value).toBe('orderBook');
    });
});

/**
 * A settings map that arrives wholesale from somewhere else brings its own
 * history with it. The record left behind describes a map that is no longer
 * here, and a map written by a build older than a merge carries the retired ids
 * and none of the ids that replaced them — so without forgetting the record, the
 * settings the user chose read as never chosen.
 */
describe('a settings map arriving from elsewhere is still reconciled', () => {
    const KEY = 'script_settingsMap_alice';
    /**
     * A character whose settings have already been carried across — recorded
     * both the way this build records it and the way the builds before it did,
     * since either is what a real profile is holding.
     */
    const migrated = () => {
        stored.set(`json:settings_key_migrations_applied_${KEY}`, ALL_MIGRATIONS);
        stored.set(`settings_key_migrations_v2_${KEY}`, true);
    };
    const oldMap = () => ({
        market_showEstimatedListingAge: {
            id: 'market_showEstimatedListingAge',
            type: 'checkbox',
            isTrue: true,
        },
    });

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
        // These measure the merge carrying a choice across, not the v3 rewrite
        // that afterwards moves every existing character to 'both'
        listingAgeForced(KEY);
    });

    test('copying another character’s map forgets this character’s record', async () => {
        migrated();
        stored.set('json:script_settingsMap_bob', oldMap());

        expect(await settingsStorage.copySettingsFromCharacter('bob')).toBe(true);
        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('orderBook');
    });

    test('a settings file written before the merge is reconciled on the next load', async () => {
        migrated();

        await settingsStorage.importSettings(JSON.stringify({ [KEY]: oldMap() }));
        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('orderBook');
    });

    test('a file that brings its own record is left to it', async () => {
        await settingsStorage.importSettings(
            JSON.stringify({
                [KEY]: {
                    labyrinthSimMaxHours: { id: 'labyrinthSimMaxHours', type: 'number', value: 6 },
                    labyrinthUpgradeMaxHours: { id: 'labyrinthUpgradeMaxHours', type: 'number', value: 96 },
                },
                [`settings_key_migrations_applied_${KEY}`]: ALL_MIGRATIONS,
            })
        );
        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthSimMaxHours.value).toBe(6);
    });

    // reconcileKeyMigrationState is the shared piece importSettings' loop above
    // uses, and what sync's applyPayload (src/features/sync/sync-payload.js)
    // calls directly with the settings-store keys a downloaded payload just
    // wrote — a payload is the same "map landed wholesale from elsewhere" case
    // as an imported file, just without going through importSettings' own
    // key-matching loop.
    test('reconcileKeyMigrationState forgets the record for a map landed without one — a payload written before the merge', async () => {
        migrated();
        stored.set(`json:${KEY}`, oldMap());

        // What applyPayload does after importEverything writes the map: hand it
        // the settings-store keys the payload just landed
        await settingsStorage.reconcileKeyMigrationState([KEY]);
        const settings = await settingsStorage.loadSettings();

        // The user's choice (market_showEstimatedListingAge: true, folded into
        // market_listingAge) survives instead of falling back to the schema
        // default of 'off'
        expect(settings.market_listingAge.value).toBe('orderBook');
    });

    test('reconcileKeyMigrationState leaves the record alone when the same batch of keys brings its own', async () => {
        migrated();
        stored.set(`json:${KEY}`, {
            labyrinthSimMaxHours: { id: 'labyrinthSimMaxHours', type: 'number', value: 6 },
            labyrinthUpgradeMaxHours: { id: 'labyrinthUpgradeMaxHours', type: 'number', value: 96 },
        });
        // A payload that also carried its own migration record for this map,
        // still saying the merge is done
        stored.set(`json:settings_key_migrations_applied_${KEY}`, ALL_MIGRATIONS);

        await settingsStorage.reconcileKeyMigrationState([KEY, `settings_key_migrations_applied_${KEY}`]);
        const settings = await settingsStorage.loadSettings();

        // Not reconciled: the hand-set ceiling of 6 is respected rather than
        // replaced by the largest of the (nonexistent) retired ids
        expect(settings.labyrinthSimMaxHours.value).toBe(6);
    });
});

describe('the marketplace buy-strategy default change is new-installs-only, by design', () => {
    // market_autoFillBuyStrategy's schema default moved from 'outbid' to
    // 'match', but — unlike the labyrinth defaults above — it has no
    // DEFAULT_REWRITES entry, deliberately: an existing user's stored
    // 'outbid' is their chosen strategy, not a stale default to be nudged off.
    // Only a fresh install (nothing stored at all) ever sees 'match'.
    const KEY = 'script_settingsMap_alice';

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('an existing user with outbid stored keeps outbid after load', async () => {
        stored.set(`json:${KEY}`, {
            market_autoFillBuyStrategy: { id: 'market_autoFillBuyStrategy', type: 'select', value: 'outbid' },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.market_autoFillBuyStrategy.value).toBe('outbid');
        // and nothing rewrote the stored value either
        expect(stored.get(`json:${KEY}`).market_autoFillBuyStrategy.value).toBe('outbid');
    });
});

describe('the time-format default change to "auto" is new-installs-only, by design', () => {
    // market_listingTimeFormat's schema default moved from '24hour' to 'auto',
    // and — like the buy-strategy default above — it has no DEFAULT_REWRITES
    // entry. An existing user's stored '24hour' or '12hour' is a choice they
    // made, not a stale default to be nudged onto the device clock.
    const KEY = 'script_settingsMap_alice';

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('an existing user with 24hour stored keeps 24hour after load', async () => {
        stored.set(`json:${KEY}`, {
            market_listingTimeFormat: { id: 'market_listingTimeFormat', type: 'select', value: '24hour' },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingTimeFormat.value).toBe('24hour');
        expect(stored.get(`json:${KEY}`).market_listingTimeFormat.value).toBe('24hour');
    });

    test('a fresh install with nothing stored gets auto', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingTimeFormat.value).toBe('auto');
    });
});

describe('the value-badge default change is new-installs-only, by design', () => {
    // inv_valueBadges's schema default moved from 'off' to 'sorting', to match
    // what the maintainer actually runs. It has no DEFAULT_REWRITES entry: an
    // existing user's stored value is a choice they made, not a stale default
    // to be nudged onto the new one. market_listingAge started the same way and
    // is now the exception — see the forcing below, which the maintainer asked
    // for because its stored value is derived rather than chosen.
    const KEY = 'script_settingsMap_alice';

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('an existing user with off stored keeps it after load', async () => {
        stored.set(`json:${KEY}`, {
            inv_valueBadges: { id: 'inv_valueBadges', type: 'select', value: 'off' },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.inv_valueBadges.value).toBe('off');
        expect(stored.get(`json:${KEY}`).inv_valueBadges.value).toBe('off');
    });

    test('a fresh install with nothing stored gets both and sorting', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('both');
        expect(settings.inv_valueBadges.value).toBe('sorting');
        // and nothing was written for either — the default is read from the schema, not stored
        expect(stored.get(`json:${KEY}`)?.market_listingAge).toBeUndefined();
        expect(stored.get(`json:${KEY}`)?.inv_valueBadges).toBeUndefined();
    });
});

describe('every existing character is moved to listing age "both", once', () => {
    // The dropdown's default is 'both', but an existing character's stored
    // value came from KEY_MIGRATIONS deriving the three switches it replaced,
    // so a character whose old switches were off or partly on never saw the new
    // default. The maintainer asked for all of them to be moved across once.
    const KEY = 'script_settingsMap_alice';
    const FLAG = `settings_default_rewrites_v3_${KEY}`;

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test.each(['off', 'myListings', 'orderBook'])('a stored %s becomes both, and is saved', async (value) => {
        stored.set(`json:${KEY}`, { market_listingAge: { id: 'market_listingAge', type: 'select', value } });

        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('both');
        expect(stored.get(`json:${KEY}`).market_listingAge.value).toBe('both');
    });

    test('a character still on the three old switches is migrated and then moved across', async () => {
        stored.set(`json:${KEY}`, {
            market_showEstimatedListingAge: { id: 'market_showEstimatedListingAge', type: 'checkbox', isTrue: true },
        });

        const settings = await settingsStorage.loadSettings();

        // The migration alone would have derived 'orderBook'
        expect(settings.market_listingAge.value).toBe('both');
    });

    test('runs once: a narrower value re-picked afterwards is left alone', async () => {
        stored.set(`json:${KEY}`, { market_listingAge: { id: 'market_listingAge', type: 'select', value: 'off' } });
        await settingsStorage.loadSettings();

        const map = stored.get(`json:${KEY}`);
        map.market_listingAge = { id: 'market_listingAge', type: 'select', value: 'myListings' };
        stored.set(`json:${KEY}`, map);

        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('myListings');
    });

    test('the older rewrite batch is not replayed by this one', async () => {
        // v2 is recorded as done and the user has since turned the live combat
        // sim back on by hand; adding a batch must not undo that
        stored.set(`settings_default_rewrites_v2_${KEY}`, true);
        stored.set(`json:${KEY}`, {
            labyrinthLiveCombatSim: { id: 'labyrinthLiveCombatSim', type: 'checkbox', isTrue: true },
            market_listingAge: { id: 'market_listingAge', type: 'select', value: 'off' },
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.labyrinthLiveCombatSim.isTrue).toBe(true);
        expect(settings.market_listingAge.value).toBe('both');
    });

    test('a fresh install writes nothing and keeps the schema default', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.market_listingAge.value).toBe('both');
        expect(stored.get(`json:${KEY}`)?.market_listingAge).toBeUndefined();
    });
});

describe('every existing character is moved to "K marks items to sell", once', () => {
    // A K mark now means sell by default. Existing characters move across too,
    // including ones whose map stores 'keep', because the marks were retired
    // with it (features/market/self-use-wanted.js).
    const KEY = 'script_settingsMap_alice';
    const FLAG = `settings_default_rewrites_v4_${KEY}`;
    const meaning = (value) => ({ selfUse_markMeaning: { id: 'selfUse_markMeaning', type: 'select', value } });

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('the schema default is sell', async () => {
        const settings = await settingsStorage.loadSettings();

        expect(settings.selfUse_markMeaning.value).toBe('sell');
    });

    test('a stored keep becomes sell, and is saved', async () => {
        stored.set(`json:${KEY}`, meaning('keep'));

        const settings = await settingsStorage.loadSettings();

        expect(settings.selfUse_markMeaning.value).toBe('sell');
        expect(stored.get(`json:${KEY}`).selfUse_markMeaning.value).toBe('sell');
    });

    test('runs once: a keep picked again afterwards is left alone', async () => {
        stored.set(`json:${KEY}`, meaning('keep'));
        await settingsStorage.loadSettings();

        const map = stored.get(`json:${KEY}`);
        map.selfUse_markMeaning = meaning('keep').selfUse_markMeaning;
        stored.set(`json:${KEY}`, map);

        const settings = await settingsStorage.loadSettings();
        expect(settings.selfUse_markMeaning.value).toBe('keep');
        const again = await settingsStorage.loadSettings();
        expect(again.selfUse_markMeaning.value).toBe('keep');
    });

    test('a fresh install writes nothing and the flag is set', async () => {
        await settingsStorage.loadSettings();

        expect(stored.get(`json:${KEY}`)?.selfUse_markMeaning).toBeUndefined();
    });
});

describe('a one-time change whose done record cannot be read is not made again', () => {
    const KEY = 'script_settingsMap_alice';
    const KEEP = { selfUse_markMeaning: { id: 'selfUse_markMeaning', type: 'select', value: 'keep' } };
    const HOURS = {
        labyrinthRecommendSimHours: { id: 'labyrinthRecommendSimHours', type: 'number', value: 5000 },
        labyrinthSimMaxHours: { id: 'labyrinthSimMaxHours', type: 'number', value: 20 },
    };

    /** Load with every read of one key failing, as the real storage answers it */
    const loadWithUnreadable = async (unreadable) => {
        const names = ['get', 'getJSON', 'tryGet'];
        const real = names.map((name) => storage[name].getMockImplementation());
        names.forEach((name, i) =>
            storage[name].mockImplementation((key, area, fallback) =>
                key === unreadable ? Promise.resolve(name === 'tryGet' ? null : fallback) : real[i](key, area, fallback)
            )
        );
        const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            return await settingsStorage.loadSettings();
        } finally {
            names.forEach((name, i) => storage[name].mockImplementation(real[i]));
            quiet.mockRestore();
        }
    };

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('a keep picked by hand after the rewrite stays keep', async () => {
        stored.set(`settings_default_rewrites_v4_${KEY}`, true);
        stored.set(`json:${KEY}`, { ...KEEP });

        const settings = await loadWithUnreadable(`settings_default_rewrites_v4_${KEY}`);

        expect(settings.selfUse_markMeaning.value).toBe('keep');
        expect(stored.get(`json:${KEY}`).selfUse_markMeaning.value).toBe('keep');
    });

    test('a sim limit picked after the merge of the old ones stays', async () => {
        const state = `settings_key_migrations_applied_${KEY}`;
        stored.set(`json:${state}`, ALL_MIGRATIONS);
        stored.set(`json:${KEY}`, { ...HOURS });

        const settings = await loadWithUnreadable(state);

        expect(settings.labyrinthSimMaxHours.value).toBe(20);
        expect(stored.get(`json:${KEY}`).labyrinthSimMaxHours.value).toBe(20);
    });

    test('a migration never made survives a save in between, and is recorded by the next load', async () => {
        const state = `settings_key_migrations_applied_${KEY}`;
        const on = (id) => ({ [id]: { id, type: 'checkbox', isTrue: true } });
        stored.set(`json:${KEY}`, {
            ...on('profitCalc_patientTick'),
            ...on('labyrinthSimUncapped'),
            ...on('invSort_showBadges'),
            labyrinthRecommendSimHours: HOURS.labyrinthRecommendSimHours,
            itemTooltip_alchemyInsteadGoldPerHour: { type: 'number', value: 700 },
        });

        const loaded = await loadWithUnreadable(state);
        expect(stored.has(`json:${state}`)).toBe(false);
        // Any change: the save fills every id the stored map lacks from the map in hand
        loaded.networth.isTrue = false;
        expect(await settingsStorage.saveSettings(loaded, ['networth'])).toBe(true);

        const settings = await settingsStorage.loadSettings();
        expect(settings.profitCalc_patientTickBuy.isTrue).toBe(true);
        expect(settings.profitCalc_patientTickSell.isTrue).toBe(true);
        expect(settings.labyrinthSimCaps.value).toBe('precision');
        expect(settings.labyrinthSimMaxHours.value).toBe(5000);
        expect(settings.inv_valueBadges.value).toBe('sorting');
        expect(settings.actionPanel_craftingPlanGoldPerHour.value).toBe(700);
        expect(stored.get(`json:${KEY}`).itemTooltip_alchemyInsteadGoldPerHour).toBeUndefined();
        expect(stored.get(`json:${state}`)).toEqual(ALL_MIGRATIONS);
    });

    describe('the Instead of buying highlighted figure moves from per unit to per hour, once', () => {
        const ID = 'itemTooltip_alchemyInsteadHeadline';
        const pick = (value) => ({ [ID]: { id: ID, type: 'select', value } });

        test('a stored per-unit choice becomes per hour, saved, and a later re-pick sticks', async () => {
            stored.set(`json:${KEY}`, pick('perUnit'));
            expect((await settingsStorage.loadSettings())[ID].value).toBe('perHour');
            expect(stored.get(`json:${KEY}`)[ID].value).toBe('perHour');

            stored.set(`json:${KEY}`, pick('perUnit'));
            expect((await settingsStorage.loadSettings())[ID].value).toBe('perUnit');
        });

        test('another stored choice is left alone, and an unset one and a fresh install read per hour', async () => {
            stored.set(`json:${KEY}`, pick('grossPerHour'));
            expect((await settingsStorage.loadSettings())[ID].value).toBe('grossPerHour');
            stored.clear();
            expect((await settingsStorage.loadSettings())[ID].value).toBe('perHour');
        });
    });

    test('a rewrite never made is still made after a save in between', async () => {
        stored.set(`json:${KEY}`, { ...KEEP });

        const loaded = await loadWithUnreadable(`settings_default_rewrites_v4_${KEY}`);
        loaded.networth.isTrue = false;
        await settingsStorage.saveSettings(loaded, ['networth']);

        expect((await settingsStorage.loadSettings()).selfUse_markMeaning.value).toBe('sell');
    });

    test('a rewrite never made is made by the next load that can read its flag', async () => {
        stored.set(`json:${KEY}`, { ...KEEP });

        await loadWithUnreadable(`settings_default_rewrites_v4_${KEY}`);
        expect(stored.get(`json:${KEY}`).selfUse_markMeaning.value).toBe('keep');

        expect((await settingsStorage.loadSettings()).selfUse_markMeaning.value).toBe('sell');
        expect(stored.get(`json:${KEY}`).selfUse_markMeaning.value).toBe('sell');
    });
});

describe('flipped checkbox defaults reach new players only', () => {
    const KEY = 'script_settingsMap_alice';
    const IDS = [
        'market_enhanceProfitPerHour',
        'labyrinthMissingSuppliesButton',
        'labyrinthRoomDistribution',
        'enhanceSim_protectionMarketplaceButton',
        'combatProfileButton',
        'guildMembersShowGameMode',
        'simulateScrollEffects',
        'itemTooltip_multiActionProfit',
        'networth_abilityBooksAsInventory',
        'upgradeAdvisor_compareRoutes',
        // A device-wide (shared) setting: pinned in the character's map, which the shared map overlays
        'sync_splitGist',
    ];
    const box = (id, isTrue) => ({ id, type: 'checkbox', isTrue });

    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('a fresh install takes the new default and pins nothing', async () => {
        const settings = await settingsStorage.loadSettings();

        for (const id of IDS) expect(settings[id].isTrue).toBe(true);
        expect(stored.get(`json:${KEY}`)?.[IDS[0]]).toBeUndefined();
        expect(stored.get('json:script_settingsMap_shared')?.sync_splitGist).toBeUndefined();
    });

    describe('a device-wide pinned id (the split sync layout) is pinned in the device-wide map too', () => {
        const SHARED = 'json:script_settingsMap_shared';

        test('an existing player missing it gets off there, stamped as a pin, so a switch window reads off', async () => {
            // A device that carried its device-wide settings out long ago: that one-time pass does not run again
            stored.set('settings_shared_scope_v4', true);
            stored.set(SHARED, { color_profit: { id: 'color_profit', value: '#123456' } });
            stored.set(`json:${KEY}`, { someOther: box('someOther', true) });
            await settingsStorage.loadSettings();
            expect(stored.get(SHARED).sync_splitGist.isTrue).toBe(false);
            expect(stored.get('json:settings_changedAt_script_settingsMap_shared').sync_splitGist).toEqual({
                at: 0,
                seq: null,
                system: true,
                pin: true,
            });
            // What sync reads at each write, whatever the loaded settings hold at that moment
            const { entry } = await settingsStorage.readSharedSetting('sync_splitGist');
            expect(entry.isTrue).toBe(false);
        });

        test('a device-wide save landing between the load’s read and the pin is kept, and a chosen value wins', async () => {
            stored.set('settings_shared_scope_v4', true);
            stored.set(SHARED, { color_profit: { id: 'color_profit', value: '#123456' } });
            stored.set(`json:${KEY}`, { someOther: box('someOther', true) });
            // Another tab saves a token and chooses the layout after this load read the device-wide map
            const real = settingsStorage._serializeWrite.bind(settingsStorage);
            const spy = vi.spyOn(settingsStorage, '_serializeWrite').mockImplementationOnce((write) => {
                stored.set(SHARED, {
                    color_profit: { id: 'color_profit', value: '#123456' },
                    sync_token: { id: 'sync_token', value: 'ghp_other_tab' },
                    sync_splitGist: { id: 'sync_splitGist', type: 'checkbox', isTrue: true },
                });
                return real(write);
            });
            await settingsStorage.loadSettings();
            spy.mockRestore();
            expect(stored.get(SHARED).sync_token.value).toBe('ghp_other_tab');
            expect(stored.get(SHARED).sync_splitGist.isTrue).toBe(true);
        });

        test('a value equal to the default is not written there: the fallback already gives it', async () => {
            stored.set(`json:${KEY}`, { sync_splitGist: box('sync_splitGist', true) });
            await settingsStorage.loadSettings();
            expect(stored.get(SHARED)?.sync_splitGist).toBeUndefined();
        });

        test('a player whose map holds off carries it there; a stored device-wide value is untouched', async () => {
            stored.set(`json:${KEY}`, { sync_splitGist: box('sync_splitGist', false) });
            await settingsStorage.loadSettings();
            expect(stored.get(SHARED).sync_splitGist.isTrue).toBe(false);

            stored.set(`json:${KEY}`, { sync_splitGist: box('sync_splitGist', true) });
            stored.set(SHARED, { sync_splitGist: box('sync_splitGist', false) });
            await settingsStorage.loadSettings();
            expect(stored.get(SHARED).sync_splitGist.isTrue).toBe(false);
        });
    });

    test('an older map that arrives by sync after a clean start is still reconciled', async () => {
        // A clean browser starts with no map...
        await settingsStorage.loadSettings();
        // ...then the sync pull brings the player's older map in, without the new ids
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });

        const settings = await settingsStorage.loadSettings();

        for (const id of IDS) expect(settings[id].isTrue).toBe(false);
    });

    test('an existing player missing the keys gets false, and it is saved', async () => {
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });

        const settings = await settingsStorage.loadSettings();

        for (const id of IDS) {
            expect(settings[id].isTrue).toBe(false);
            expect(stored.get(`json:${KEY}`)[id].isTrue).toBe(false);
        }
    });

    test('a player who saved true keeps true, and one who saved false keeps false', async () => {
        stored.set(`json:${KEY}`, {
            combatProfileButton: box('combatProfileButton', true),
            labyrinthRoomDistribution: box('labyrinthRoomDistribution', false),
        });

        const settings = await settingsStorage.loadSettings();

        expect(settings.combatProfileButton.isTrue).toBe(true);
        expect(settings.labyrinthRoomDistribution.isTrue).toBe(false);
        expect(settings.guildMembersShowGameMode.isTrue).toBe(false);
    });

    test('the hold-back cohort (ids known, false never stored) gets false', async () => {
        // whatsNew_newDefaultsOff on, ids already in knownIds: conservativeOverrides
        // never stores a false for them, so the map simply lacks the keys
        stored.set(`json:${KEY}`, { whatsNew_newDefaultsOff: box('whatsNew_newDefaultsOff', true) });

        const settings = await settingsStorage.loadSettings();

        for (const id of IDS) expect(settings[id].isTrue).toBe(false);
    });

    test('a second load changes nothing, and a later choice of true sticks', async () => {
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });
        await settingsStorage.loadSettings();

        const map = stored.get(`json:${KEY}`);
        map.combatProfileButton = box('combatProfileButton', true);
        stored.set(`json:${KEY}`, map);
        const before = JSON.stringify(map);

        const settings = await settingsStorage.loadSettings();

        expect(settings.combatProfileButton.isTrue).toBe(true);
        expect(JSON.stringify(stored.get(`json:${KEY}`))).toBe(before);
    });

    test('an older map that replaces the current one later (import, copy) is still reconciled', async () => {
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });
        await settingsStorage.loadSettings();
        // The player re-enables one, then imports an older export that predates the six ids
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });

        const settings = await settingsStorage.loadSettings();

        for (const id of IDS) expect(settings[id].isTrue).toBe(false);
    });

    test('pins are stamped as pins, so a sync merge never prefers one to a real choice', async () => {
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });
        await settingsStorage.loadSettings();

        const stamps = stored.get(`json:settings_changedAt_${KEY}`);
        for (const id of IDS) expect(stamps[id]).toEqual({ at: 0, seq: null, system: true, pin: true });
    });

    test('only a stamp a player made counts as a changed setting; pins, fills and system writes do not', async () => {
        stored.set(`json:settings_changedAt_${KEY}`, {
            chosen: { at: 1700000000000, seq: 3 },
            pinned: { at: 0, seq: null, system: true, pin: true },
            filled: { at: 0, seq: null, system: true, fill: true },
            seeded: { at: 0, seq: null, system: true },
        });

        const result = await settingsStorage.tryPlayerChangedSettingIds();

        expect(result.readable).toBe(true);
        expect([...result.ids]).toEqual(['chosen']);
    });

    test('no stamp record at all means nothing was changed, and is still readable', async () => {
        const result = await settingsStorage.tryPlayerChangedSettingIds();
        expect(result.readable).toBe(true);
        expect(result.ids.size).toBe(0);
    });

    test('with no map on disk (an earlier write failed), the pins are not written alone', async () => {
        const saved = { someOther: box('someOther', true) };
        const result = await settingsStorage.applyPinnedPreviousDefaults(saved, KEY);

        for (const id of IDS) expect(result[id].isTrue).toBe(false);
        expect(stored.has(`json:${KEY}`)).toBe(false);
    });

    test('a fresh install that saves through the normal path is not pinned afterwards', async () => {
        await settingsStorage.loadSettings();
        // Its own save fills every absent id from the live values, the new defaults included
        await settingsStorage.setSetting('actionQueue_showXp', true);
        expect(stored.get(`json:${KEY}`)?.combatProfileButton?.isTrue).toBe(true);

        const settings = await settingsStorage.loadSettings();

        expect(settings.combatProfileButton.isTrue).toBe(true);
    });

    test('simulateScrollEffects (a checkboxWithButton): new players get it on, existing players stay off', async () => {
        const fresh = await settingsStorage.loadSettings();
        expect(fresh.simulateScrollEffects.isTrue).toBe(true);

        stored.clear();
        // Never touched: no stored entry at all
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });
        const existing = await settingsStorage.loadSettings();
        expect(existing.simulateScrollEffects.isTrue).toBe(false);
        expect(stored.get(`json:${KEY}`).simulateScrollEffects.isTrue).toBe(false);

        // Chosen: on stays on, off stays off, in the shape the settings panel writes
        stored.clear();
        stored.set(`json:${KEY}`, {
            simulateScrollEffects: { id: 'simulateScrollEffects', type: 'checkboxWithButton', isTrue: true },
        });
        expect((await settingsStorage.loadSettings()).simulateScrollEffects.isTrue).toBe(true);

        stored.clear();
        stored.set(`json:${KEY}`, {
            simulateScrollEffects: { id: 'simulateScrollEffects', type: 'checkboxWithButton', isTrue: false },
        });
        expect((await settingsStorage.loadSettings()).simulateScrollEffects.isTrue).toBe(false);
    });

    test('a default flipped the other way keeps existing players on, and a new player off', async () => {
        // guildTrialAutoOpenScoreboard went true -> false for new players only
        const fresh = await settingsStorage.loadSettings();
        expect(fresh.guildTrialAutoOpenScoreboard.isTrue).toBe(false);

        stored.clear();
        stored.set(`json:${KEY}`, { someOther: box('someOther', true) });
        const existing = await settingsStorage.loadSettings();
        expect(existing.guildTrialAutoOpenScoreboard.isTrue).toBe(true);
        expect(stored.get(`json:${KEY}`).guildTrialAutoOpenScoreboard.isTrue).toBe(true);

        stored.clear();
        stored.set(`json:${KEY}`, { guildTrialAutoOpenScoreboard: box('guildTrialAutoOpenScoreboard', false) });
        expect((await settingsStorage.loadSettings()).guildTrialAutoOpenScoreboard.isTrue).toBe(false);
    });
});

describe('SettingsStorage copy-from-character', () => {
    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('syncing to other characters carries the per-character task lists along', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        stored.set('json:taskProtectedHrids_alice', ['/actions/a']);
        // No auto-reroll list for alice: bob's stays untouched

        const count = await settingsStorage.syncSettingsToAllCharacters({ featureX: { isTrue: true } });

        expect(count).toBe(1);
        expect(stored.get('json:script_settingsMap_bob')).toEqual({ featureX: { isTrue: true } });
        expect(stored.get('json:taskProtectedHrids_bob')).toEqual(['/actions/a']);
        expect(stored.has('json:taskAutoRerollHrids_bob')).toBe(false);
    });

    test('does not count a character whose settings copy was refused', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        refuseNextMapWrite('script_settingsMap_bob');

        const count = await settingsStorage.syncSettingsToAllCharacters({ featureX: { isTrue: true } });

        expect(count).toBe(0);
        expect(stored.has('json:script_settingsMap_bob')).toBe(false);
    });

    test('copies a source character map onto the current character', async () => {
        const bobMap = { featureX: { isTrue: true }, mode: { value: 'fast' } };
        stored.set('json:script_settingsMap_bob', bobMap);

        const ok = await settingsStorage.copySettingsFromCharacter('bob');

        expect(ok).toBe(true);
        expect(stored.get('json:script_settingsMap_alice')).toEqual(bobMap);
    });

    test('does not report a copy whose destination write was refused', async () => {
        stored.set('json:script_settingsMap_bob', { featureX: { isTrue: true } });
        refuseNextMapWrite('script_settingsMap_alice');

        expect(await settingsStorage.copySettingsFromCharacter('bob')).toBe(false);
        expect(stored.has('json:script_settingsMap_alice')).toBe(false);
    });

    test('refuses to copy from self, an unknown id, or an empty map', async () => {
        stored.set('json:script_settingsMap_empty', {});

        expect(await settingsStorage.copySettingsFromCharacter('alice')).toBe(false);
        expect(await settingsStorage.copySettingsFromCharacter('ghost')).toBe(false);
        expect(await settingsStorage.copySettingsFromCharacter('empty')).toBe(false);
        expect(await settingsStorage.copySettingsFromCharacter(null)).toBe(false);
        expect(stored.get('json:script_settingsMap_alice')).toBeUndefined();
    });

    test('a character switch mid-copy does not land the source map on the arriving character', async () => {
        // The destination key used to be asked for after the source read came
        // back, so the map went to whoever was current *then* — the arriving
        // character's settings replaced by a map they never asked for.
        stored.set('json:script_settingsMap_bob', { featureX: { isTrue: true } });
        storage.getJSON.mockImplementationOnce(async (key, _area, defaultValue) => {
            settingsStorage.setCharacterId('carol', 'Carol');
            return stored.get(`json:${key}`) ?? defaultValue;
        });

        expect(await settingsStorage.copySettingsFromCharacter('bob')).toBe(false);
        expect(stored.has('json:script_settingsMap_carol')).toBe(false);
        expect(stored.has('json:script_settingsMap_alice')).toBe(false);
        settingsStorage.setCharacterId('alice', 'Alice');
    });

    test('lists only other characters that actually have settings', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
            { id: 'carol', name: 'Carol' },
        ]);
        stored.set('json:script_settingsMap_bob', { x: { isTrue: true } });
        // carol is known but has no settings map; alice is the current character

        const candidates = await settingsStorage.charactersWithSettings();

        expect(candidates).toEqual([{ id: 'bob', name: 'Bob' }]);
    });
});

describe('a settings store that cannot be read', () => {
    const KEY = 'script_settingsMap_alice';
    /** A saved map with one choice made off the defaults */
    const saved = () => ({
        whatsNew_showPopup: { id: 'whatsNew_showPopup', type: 'checkbox', isTrue: false },
        ironCow_enabled: { id: 'ironCow_enabled', type: 'checkbox', isTrue: true },
    });

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    test("a readable load is reported as one, and reads the user's values", async () => {
        stored.set(`json:${KEY}`, saved());
        const map = await settingsStorage.loadSettings();
        expect(settingsStorage.lastLoadReadable).toBe(true);
        expect(map.whatsNew_showPopup.isTrue).toBe(false);
        expect(map.ironCow_enabled.isTrue).toBe(true);
    });

    test('reads the character key once, not once for the probe and again to parse it', async () => {
        // loadSettings() used to follow tryGet() (a probe, to tell "absent"
        // from "could not be read") with a second getJSON() of the exact same
        // key just to get it parsed — a redundant IndexedDB round trip on
        // every settings load, on the hot startup path. It now parses the
        // value the probe already read.
        stored.set(`json:${KEY}`, saved());
        // The once-per-profile account-wide carry-over reads every character's map, this one included; it is
        // not the load's own read, and it is done
        stored.set('settings_shared_scope_v4', true);
        storage.getJSON.mockClear();
        storage.tryGet.mockClear();

        const map = await settingsStorage.loadSettings();

        expect(map.ironCow_enabled.isTrue).toBe(true);
        expect(storage.tryGet.mock.calls.filter(([key]) => key === KEY)).toHaveLength(1);
        expect(storage.getJSON).not.toHaveBeenCalledWith(KEY, expect.anything(), expect.anything());
    });

    test('a load that cannot be made says so, answers defaults, and runs no migration', async () => {
        stored.set(`json:${KEY}`, saved());
        stored.set('json:known_character_ids', [{ id: 'bob', name: 'Bob' }]);
        outage.on = true;

        const map = await settingsStorage.loadSettings();
        expect(settingsStorage.lastLoadReadable).toBe(false);
        expect(map.whatsNew_showPopup.isTrue).toBe(true);
        expect(map.ironCow_enabled.isTrue).toBe(false);

        outage.on = false;
        // Neither the map nor the known-characters list was touched
        expect(stored.get(`json:${KEY}`)).toEqual(saved());
        expect(stored.get('json:known_character_ids')).toEqual([{ id: 'bob', name: 'Bob' }]);
    });

    test('setSetting does not write a map it could not read', async () => {
        stored.set(`json:${KEY}`, saved());
        outage.on = true;
        await settingsStorage.setSetting('whatsNew_newDefaultsOff', true);
        outage.on = false;
        expect(stored.get(`json:${KEY}`)).toEqual(saved());

        // And writes once it can
        await settingsStorage.setSetting('whatsNew_newDefaultsOff', true);
        expect(stored.get(`json:${KEY}`).whatsNew_newDefaultsOff.isTrue).toBe(true);
        expect(stored.get(`json:${KEY}`).ironCow_enabled.isTrue).toBe(true);
    });

    test('setSetting does not file one character’s map under another’s key', async () => {
        // `loadSettings()` reads the key that was current when it started;
        // `saveSettings()` used to ask for the key that is current when it
        // runs. A character switch in that gap wrote the departing character's
        // whole settings map, plus this edit, over the arriving character's.
        stored.set(`json:${KEY}`, saved());
        storage.tryGet.mockImplementationOnce(async (key) => {
            settingsStorage.setCharacterId('carol', 'Carol');
            const value = stored.get(`json:${key}`) ?? stored.get(key);
            return value != null ? { found: true, value } : { found: false, value: null };
        });

        await settingsStorage.setSetting('whatsNew_newDefaultsOff', true);

        expect(stored.has('json:script_settingsMap_carol')).toBe(false);
        // Alice's own load pinned the flipped defaults into her map; nothing else changed
        expect(stored.get(`json:${KEY}`)).toMatchObject(saved());
        expect(stored.get(`json:${KEY}`).whatsNew_newDefaultsOff).toEqual(saved().whatsNew_newDefaultsOff);
        settingsStorage.setCharacterId('alice', 'Alice');
    });

    describe('saveSettingsKeepingStored', () => {
        test('refuses when the store cannot be read', async () => {
            stored.set(`json:${KEY}`, saved());
            outage.on = true;
            const map = settingsStorage.buildDefaults();
            expect(await settingsStorage.saveSettingsKeepingStored(map)).toBe(false);
            outage.on = false;
            expect(stored.get(`json:${KEY}`)).toEqual(saved());
        });

        test('keeps every stored entry the session left at its default, and writes the ones it changed', async () => {
            stored.set(`json:${KEY}`, saved());
            const map = settingsStorage.buildDefaults();
            map.whatsNew_newDefaultsOff.isTrue = !map.whatsNew_newDefaultsOff.isTrue;

            expect(await settingsStorage.saveSettingsKeepingStored(map)).toBe(true);
            const after = stored.get(`json:${KEY}`);
            // The user's choices, which the session never saw, stand
            expect(after.whatsNew_showPopup.isTrue).toBe(false);
            expect(after.ironCow_enabled.isTrue).toBe(true);
            // The session's own change lands
            expect(after.whatsNew_newDefaultsOff.isTrue).toBe(map.whatsNew_newDefaultsOff.isTrue);
            // And the rest of the schema is filled in as a whole-map write would
            expect(Object.keys(after).length).toBe(Object.keys(map).length);
        });

        test('a store with nothing under the key is written whole', async () => {
            const map = settingsStorage.buildDefaults();
            expect(await settingsStorage.saveSettingsKeepingStored(map)).toBe(true);
            expect(stored.get(`json:${KEY}`)).toEqual(map);
        });

        test('reports false when the final settings write is refused', async () => {
            const map = settingsStorage.buildDefaults();
            refuseNextMapWrite(KEY);

            expect(await settingsStorage.saveSettingsKeepingStored(map)).toBe(false);
            expect(stored.has(`json:${KEY}`)).toBe(false);
        });
    });
});

describe('the known-characters roster holds one entry per character', () => {
    beforeEach(() => {
        stored.clear();
        outage.on = false;
    });

    test('a numeric game id matches the stored string entry instead of duplicating it', async () => {
        stored.set('json:known_character_ids', [{ id: '30404', name: 'MillenniumTest' }]);

        // The game sends the id as a number; before the type fix this pushed a duplicate
        await settingsStorage.addToKnownCharacters(30404, 'MillenniumTest');

        const list = await settingsStorage.getKnownCharacters();
        expect(list).toEqual([{ id: '30404', name: 'MillenniumTest' }]);
    });

    test('a roster the duplicate bug inflated heals itself on read', async () => {
        stored.set('json:known_character_ids', [
            { id: '30404', name: '30404' },
            ...Array.from({ length: 150 }, () => ({ id: 30404, name: 'MillenniumTest' })),
            ...Array.from({ length: 7 }, () => ({ id: '32030', name: 'MillenniumTestIC' })),
        ]);

        const list = await settingsStorage.getKnownCharacters();

        expect(list).toEqual([
            { id: '30404', name: 'MillenniumTest' },
            { id: '32030', name: 'MillenniumTestIC' },
        ]);
        // Healed roster is written back, so the collapse happens once
        expect(stored.get('json:known_character_ids')).toHaveLength(2);
    });

    test('a real name is never replaced by an id echoed as one', async () => {
        stored.set('json:known_character_ids', [
            { id: '30404', name: 'MillenniumTest' },
            { id: '30404', name: '30404' },
        ]);

        expect(await settingsStorage.getKnownCharacters()).toEqual([{ id: '30404', name: 'MillenniumTest' }]);
    });

    test('a genuinely new character is still added, id stored as a string', async () => {
        await settingsStorage.addToKnownCharacters(99999, 'NewAlt');

        expect(await settingsStorage.getKnownCharacters()).toEqual([{ id: '99999', name: 'NewAlt' }]);
    });
});

describe('a character taken off the known-characters roster', () => {
    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.setCharacterId('alice', 'Alice');
    });

    afterEach(() => {
        settingsStorage.setCharacterId('alice', 'Alice');
    });

    const roster = () => stored.get('json:known_character_ids');

    test('loses its roster entry and keeps its saved settings', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        stored.set('json:script_settingsMap_bob', { a: { id: 'a', value: 1 } });

        expect(await settingsStorage.removeKnownCharacter('bob')).toBe(true);

        expect(roster()).toEqual([{ id: 'alice', name: 'Alice' }]);
        expect(stored.get('json:script_settingsMap_bob')).toEqual({ a: { id: 'a', value: 1 } });
    });

    test('the character in play is never removed, compared as strings', async () => {
        settingsStorage.setCharacterId(30404, 'MillenniumTest');
        stored.set('json:known_character_ids', [
            { id: '30404', name: 'MillenniumTest' },
            { id: 'bob', name: 'Bob' },
        ]);

        expect(await settingsStorage.removeKnownCharacter('30404')).toBe(false);
        expect(await settingsStorage.removeKnownCharacter(30404)).toBe(false);
        expect(roster()).toHaveLength(2);
    });

    test('nothing is removed while no character is known, or for an id not listed', async () => {
        stored.set('json:known_character_ids', [{ id: 'bob', name: 'Bob' }]);
        expect(await settingsStorage.removeKnownCharacter('nobody')).toBe(false);
        settingsStorage.setCharacterId(null);
        expect(await settingsStorage.removeKnownCharacter('bob')).toBe(false);
        expect(roster()).toEqual([{ id: 'bob', name: 'Bob' }]);
    });

    test('a roster that cannot be read or written is left as it was, and the answer is no', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        outage.on = true;
        expect(await settingsStorage.removeKnownCharacter('bob')).toBe(false);
        outage.on = false;
        expect(roster()).toHaveLength(2);

        // Readable, but the write is refused
        storage.setJSON.mockImplementationOnce(() => Promise.resolve(false));
        expect(await settingsStorage.removeKnownCharacter('bob')).toBe(false);
    });

    test('a removed character that is still played lists itself again on its next load', async () => {
        stored.set('json:known_character_ids', [{ id: 'bob', name: 'Bob' }]);
        stored.set('json:script_settingsMap_alice', {});

        await settingsStorage.loadSettings();

        expect(roster()).toEqual([
            { id: 'bob', name: 'Bob' },
            { id: 'alice', name: 'Alice' },
        ]);
    });

    test('a roster read that fails on load is not rewritten as this character alone', async () => {
        stored.set('json:known_character_ids', [{ id: 'bob', name: 'Bob' }]);
        storage.tryGet.mockImplementation(async (key) => {
            if (key === 'known_character_ids') return null;
            const value = stored.get(`json:${key}`) ?? stored.get(key);
            return value != null ? { found: true, value } : { found: false, value: null };
        });
        try {
            await settingsStorage.addToKnownCharacters('alice', 'Alice');
        } finally {
            storage.tryGet.mockImplementation((key) => {
                if (outage.on) return Promise.resolve(null);
                const value = stored.get(`json:${key}`) ?? stored.get(key);
                return Promise.resolve(value != null ? { found: true, value } : { found: false, value: null });
            });
        }
        expect(roster()).toEqual([{ id: 'bob', name: 'Bob' }]);
    });
});

describe('a save keeps setting ids this build does not know about', () => {
    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('an id absent from the schema survives a whole-map write', async () => {
        // What a sync pull leaves behind: the newer build's id is on disk, and
        // this build's `loadSettings()` has no entry for it, so it is simply
        // not in the map handed to `saveSettings`
        stored.set('json:script_settingsMap_alice', {
            chatCommands: { isTrue: true },
            futureFeature_enabled: { isTrue: false },
        });

        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } });

        const written = stored.get('json:script_settingsMap_alice');
        expect(written.chatCommands).toEqual({ isTrue: false });
        // Dropping this is how an old build strips settings the player chose on
        // a newer one, and they come back as defaults on the next upgrade
        expect(written.futureFeature_enabled).toEqual({ isTrue: false });
    });

    test('two scoped saves in flight together both land', async () => {
        // Ticking two checkboxes in quick succession: each save reads the
        // stored map before the other has written, and the later write used to
        // put the earlier one's change back
        stored.set('json:script_settingsMap_alice', {
            chatCommands: { isTrue: true },
            whatsNew_showPopup: { isTrue: true },
        });
        const map = { chatCommands: { isTrue: false }, whatsNew_showPopup: { isTrue: false } };

        await Promise.all([
            settingsStorage.saveSettings(map, new Set(['chatCommands'])),
            settingsStorage.saveSettings(map, new Set(['whatsNew_showPopup'])),
        ]);

        const written = stored.get('json:script_settingsMap_alice');
        expect(written.chatCommands).toEqual({ isTrue: false });
        expect(written.whatsNew_showPopup).toEqual({ isTrue: false });
    });

    test('the caller wins for every id it does mention', async () => {
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });

        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } });

        expect(stored.get('json:script_settingsMap_alice').chatCommands).toEqual({ isTrue: false });
    });

    test('a store that cannot be read for now refuses the write, and says so', async () => {
        // The map in hand may be stale: written whole it would put old values under newer stamps. The caller
        // keeps the change and saves again (see "a settings map that cannot be read" below)
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.setJSON.mockClear();
        storage.setMany.mockClear();
        outage.on = true;
        let ok;
        try {
            ok = await settingsStorage.saveSettings({ chatCommands: { isTrue: false } });
        } finally {
            outage.on = false;
            warn.mockRestore();
        }
        expect(ok).toBe(false);
        expect(storage.setJSON.mock.calls.map(([key]) => key)).not.toContain('script_settingsMap_alice');
        expect(storage.setMany).not.toHaveBeenCalled();
    });
});

describe('a saved boolean entry that carries both fields', () => {
    const KEY = 'script_settingsMap_alice';

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('loads the value the user set, not the stale isTrue beside it', async () => {
        // The shape the old setter wrote when a ticked box was unticked: the new
        // answer went into `.value` and the stale `.isTrue` was left standing.
        stored.set(`json:${KEY}`, {
            whatsNew_showPopup: { id: 'whatsNew_showPopup', type: 'checkbox', isTrue: true, value: false },
        });

        const map = await settingsStorage.loadSettings();

        expect(map.whatsNew_showPopup.isTrue).toBe(false);
        // And the stray does not come back with it, so nothing reads it again
        expect(Object.hasOwn(map.whatsNew_showPopup, 'value')).toBe(false);
    });

    test('the same heal runs the other way round', async () => {
        stored.set(`json:${KEY}`, {
            whatsNew_showPopup: { id: 'whatsNew_showPopup', type: 'checkbox', isTrue: false, value: true },
        });

        const map = await settingsStorage.loadSettings();

        expect(map.whatsNew_showPopup.isTrue).toBe(true);
    });

    test('the checkboxWithButton value-only migration still works', async () => {
        stored.set(`json:${KEY}`, {
            simulateScrollEffects: { id: 'simulateScrollEffects', type: 'checkboxWithButton', value: true },
        });

        const map = await settingsStorage.loadSettings();

        expect(map.simulateScrollEffects.isTrue).toBe(true);
        expect(Object.hasOwn(map.simulateScrollEffects, 'value')).toBe(false);
    });

    test('a boolean entry with only isTrue is left alone', async () => {
        stored.set(`json:${KEY}`, {
            whatsNew_showPopup: { id: 'whatsNew_showPopup', type: 'checkbox', isTrue: false },
        });

        const map = await settingsStorage.loadSettings();

        expect(map.whatsNew_showPopup.isTrue).toBe(false);
    });

    test('a non-boolean setting carrying both fields is untouched by the rule', async () => {
        stored.set(`json:${KEY}`, {
            actionQueue_valueMode: {
                id: 'actionQueue_valueMode',
                type: 'select',
                value: 'estimated_value',
                isTrue: true,
            },
        });

        const map = await settingsStorage.loadSettings();

        expect(map.actionQueue_valueMode.value).toBe('estimated_value');
        // The stray boolean is dropped: config's setters write whichever field
        // an entry has, so it would take the next choice in place of `.value`
        expect(Object.hasOwn(map.actionQueue_valueMode, 'isTrue')).toBe(false);
    });
});

describe('a save carries only what this client changed', () => {
    const KEY = 'script_settingsMap_alice';

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test("another client's change to an untouched id survives", async () => {
        stored.set(`json:${KEY}`, {
            chatCommands: { isTrue: true },
            xpTracker: { isTrue: true },
        });

        // A stale map: loaded before the other client wrote xpTracker
        const stale = { chatCommands: { isTrue: false }, xpTracker: { isTrue: false } };
        await settingsStorage.saveSettings(stale, ['chatCommands']);

        const written = stored.get(`json:${KEY}`);
        expect(written.chatCommands).toEqual({ isTrue: false });
        expect(written.xpTracker).toEqual({ isTrue: true });
    });

    test('an id the store does not have at all still lands', async () => {
        stored.set(`json:${KEY}`, { chatCommands: { isTrue: true } });

        await settingsStorage.saveSettings({ chatCommands: { isTrue: true }, brandNewSetting: { isTrue: true } }, [
            'chatCommands',
        ]);

        expect(stored.get(`json:${KEY}`).brandNewSetting).toEqual({ isTrue: true });
    });

    test('SAVE_ALL_KEYS writes every setting, as the reset to defaults needs', async () => {
        stored.set(`json:${KEY}`, { chatCommands: { isTrue: true }, xpTracker: { isTrue: true } });

        const defaults = { chatCommands: { isTrue: false }, xpTracker: { isTrue: false } };
        await settingsStorage.saveSettings(defaults, settingsStorage.SAVE_ALL_KEYS);

        expect(stored.get(`json:${KEY}`)).toEqual(defaults);
    });

    test('a scoped save still keeps ids this build does not know', async () => {
        stored.set(`json:${KEY}`, {
            chatCommands: { isTrue: true },
            futureFeature_enabled: { isTrue: false },
        });

        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, ['chatCommands']);

        expect(stored.get(`json:${KEY}`).futureFeature_enabled).toEqual({ isTrue: false });
    });

    test('a store that cannot be read for now refuses a scoped write too', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.setJSON.mockClear();
        storage.setMany.mockClear();
        outage.on = true;
        let ok;
        try {
            ok = await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, ['chatCommands']);
        } finally {
            outage.on = false;
            warn.mockRestore();
        }
        expect(ok).toBe(false);
        expect(storage.setJSON.mock.calls.map(([key]) => key)).not.toContain('script_settingsMap_alice');
        expect(storage.setMany).not.toHaveBeenCalled();
    });

    test('the map and its change stamp are written in one transaction, never separately', async () => {
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
        storage.setJSON.mockClear();
        storage.setMany.mockClear();

        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, ['chatCommands']);

        expect(storage.setMany).toHaveBeenCalledTimes(1);
        const [entries] = storage.setMany.mock.calls[0];
        expect(Object.keys(entries).sort()).toEqual(
            ['script_settingsMap_alice', 'settings_changedAt_script_settingsMap_alice'].sort()
        );
        expect(entries['settings_changedAt_script_settingsMap_alice'].chatCommands.at).toBeGreaterThan(0);
        // Neither half goes through a lone write
        const loneKeys = storage.setJSON.mock.calls.map(([key]) => key);
        expect(loneKeys).not.toContain('script_settingsMap_alice');
        expect(loneKeys).not.toContain('settings_changedAt_script_settingsMap_alice');
    });

    test('a refused transaction stamps nothing and reports the save as failed', async () => {
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
        storage.setMany.mockImplementationOnce(() => Promise.resolve(false));

        const ok = await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, ['chatCommands']);

        expect(ok).toBe(false);
        expect(stored.get('json:script_settingsMap_alice')).toEqual({ chatCommands: { isTrue: true } });
        expect(stored.has('json:settings_changedAt_script_settingsMap_alice')).toBe(false);
    });
});

describe('two clients on one character', () => {
    const KEY = 'script_settingsMap_alice';
    /** Let the setters' fire-and-forget save reach storage */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
        config._dirtyKeys = new Set();
        config.settingsMap = {};
        config.characterSettingsLoaded = false;
        config.settingChangeCallbacks = {};
        config.settingsLoadedCallbacks = [];
    });

    /**
     * One config singleton stands in for two clients: each "client" is the map
     * and dirty set it loaded, swapped in around its own writes. That is exactly
     * what a second tab holds — its own snapshot of the same store.
     */
    const asClient = (client) => {
        config.settingsMap = client.map;
        config._dirtyKeys = client.dirty;
        config.characterSettingsLoaded = true;
    };
    const loadClient = async () => {
        config.settingsMap = {};
        config._dirtyKeys = new Set();
        config.characterSettingsLoaded = false;
        await config.loadSettings();
        return { map: config.settingsMap, dirty: config._dirtyKeys };
    };

    test("a stale client's save does not revert the setting the other client changed", async () => {
        const a = await loadClient();
        const b = await loadClient();

        asClient(a);
        const xWanted = !config.getSetting('chatCommands');
        config.setSetting('chatCommands', xWanted);
        await settle();

        // B has been holding its map since before A's write, and knows nothing
        // about it — the whole-map save used to put B's stale copy of X back
        asClient(b);
        const yWanted = !config.getSetting('xpTracker');
        config.setSetting('xpTracker', yWanted);
        await settle();

        const written = stored.get(`json:${KEY}`);
        expect(written.chatCommands.isTrue).toBe(xWanted);
        expect(written.xpTracker.isTrue).toBe(yWanted);
    });

    test('a reset to defaults still writes every setting', async () => {
        const a = await loadClient();
        asClient(a);
        config.setSetting('chatCommands', !config.getSetting('chatCommands'));
        await settle();

        await config.resetToDefaults();

        const written = stored.get(`json:${KEY}`);
        const defaults = settingsStorage.buildDefaults();
        expect(Object.keys(written).length).toBe(Object.keys(defaults).length);
        expect(written.chatCommands.isTrue).toBe(defaults.chatCommands.isTrue);
    });
});

describe('a bench value stored before the defaults changed', () => {
    const MAP = 'json:script_settingsMap_alice';
    const LEVEL = 'enhanceSim_enhancingLevel';
    const GLOVES = 'enhanceSim_gear_gloves';

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test.each([
        ['145 from an older build', LEVEL, { value: 145 }, true],
        [
            'refined +10 from an older build',
            GLOVES,
            { value: { enabled: true, tier: 'explorers_refined', level: 10 } },
            true,
        ],
        ['the former default from an older build', LEVEL, { value: 140 }, undefined],
        ['145 written by this build', LEVEL, { value: 145, defaultsRev: 2 }, undefined],
    ])('%s is read with the right mark, before and after a save', async (_name, id, entry, typed) => {
        stored.set(MAP, { [id]: { id, ...entry } });

        const settings = await settingsStorage.loadSettings();
        expect(settings[id].typed).toBe(typed);

        await settingsStorage.saveSettings(settings, [id]);
        expect((await settingsStorage.loadSettings())[id].typed).toBe(typed);
    });

    test('a mark another tab cleared is not kept from the map in hand', async () => {
        stored.set(MAP, { [LEVEL]: { id: LEVEL, value: 145, defaultsRev: 2 } });
        const inHand = await settingsStorage.loadSettings();
        inHand[LEVEL].typed = true;

        const now = await settingsStorage.readStoredSettings('alice', inHand);

        expect(now.map[LEVEL].typed).toBeUndefined();
    });
});

describe('settings change stamps, for the sync merge', () => {
    const STAMPS = 'json:settings_changedAt_script_settingsMap_alice';
    const NOW = Date.parse('2026-05-01T12:00:00.000Z');

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
        vi.setSystemTime(new Date(NOW));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a setting changed here is stamped with the time and the sync counter reached', async () => {
        stored.set('toolasha_sync_lastSyncedSeq', 4);
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });

        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, new Set(['chatCommands']));

        expect(stored.get(STAMPS)).toEqual({ chatCommands: { at: NOW, seq: 4 } });
    });

    test('only what changed is stamped; an id saved with the value it had is not', async () => {
        stored.set('json:script_settingsMap_alice', {
            chatCommands: { isTrue: true },
            whatsNew_showPopup: { isTrue: true },
        });
        stored.set(STAMPS, { whatsNew_showPopup: { at: 1, seq: null } });

        await settingsStorage.saveSettings(
            { chatCommands: { isTrue: false }, whatsNew_showPopup: { isTrue: true } },
            new Set(['chatCommands', 'whatsNew_showPopup'])
        );

        expect(stored.get(STAMPS).whatsNew_showPopup).toEqual({ at: 1, seq: null });
        expect(stored.get(STAMPS).chatCommands.at).toBe(NOW);
    });

    test('a change over a stamp from a clock running ahead is stamped after it, so the next sync keeps it', async () => {
        stored.set('json:script_settingsMap_alice', {
            chatCommands: { isTrue: true },
            whatsNew_showPopup: { isTrue: true },
        });
        // Pulled from a device an hour ahead
        stored.set(STAMPS, {
            chatCommands: { at: NOW + 3_600_000, seq: 2 },
            whatsNew_showPopup: { at: 5, seq: 1 },
        });
        await settingsStorage.saveSettings(
            { chatCommands: { isTrue: false }, whatsNew_showPopup: { isTrue: false } },
            new Set(['chatCommands', 'whatsNew_showPopup'])
        );
        expect(stored.get(STAMPS).chatCommands.at).toBe(NOW + 3_600_001);
        // An older held stamp leaves the clock as it is
        expect(stored.get(STAMPS).whatsNew_showPopup.at).toBe(NOW);
    });

    test('once the server clock is known, a change over a stamp from a clock ahead still wins the next pull', async () => {
        const clock = await import('./server-clock.js');
        const { localStampWins } = await import('../features/sync/sync-payload.js');
        clock.resetServerClock();
        clock.noteServerStamp(NOW, NOW);
        const ahead = { at: NOW + 3_600_000, seq: 2 };
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
        stored.set(STAMPS, { chatCommands: ahead });
        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, new Set(['chatCommands']));
        clock.resetServerClock();
        // A peer that pulled the hour-ahead stamp still holds it
        expect(localStampWins(stored.get(STAMPS).chatCommands, ahead)).toBe(true);
        expect(localStampWins(ahead, stored.get(STAMPS).chatCommands)).toBe(false);
    });

    test('a save with no dirty tracking still stamps what it changed', async () => {
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } });
        expect(stored.get(STAMPS).chatCommands.at).toBe(NOW);
    });

    test('a reset stamps every setting it moved', async () => {
        stored.set('json:script_settingsMap_alice', {
            chatCommands: { isTrue: true },
            whatsNew_showPopup: { isTrue: false },
        });
        await settingsStorage.saveSettings(
            { chatCommands: { isTrue: false }, whatsNew_showPopup: { isTrue: true } },
            settingsStorage.SAVE_ALL_KEYS
        );
        expect(Object.keys(stored.get(STAMPS)).sort()).toEqual(['chatCommands', 'whatsNew_showPopup']);
    });

    describe('the split sync layout is chosen only by setting it', () => {
        // Chosen, it writes the split layout over any gist (devices older than 3.97.0 stop reading); unchosen,
        // sync follows the gist. A whole map landed from a new install (default on) must not read as chosen
        const SHARED_STAMPS = 'json:settings_changedAt_script_settingsMap_shared';
        const chosen = async () => (await settingsStorage.tryPlayerChangedSettingIds()).ids.has('sync_splitGist');
        const existing = () => {
            stored.set('json:script_settingsMap_alice', {
                sync_splitGist: { isTrue: false },
                chatCommands: { isTrue: true },
            });
            stored.set('json:script_settingsMap_shared', { sync_splitGist: { isTrue: false } });
        };

        test('a toggle of it alone is a choice, here and in the device-wide map', async () => {
            existing();
            await settingsStorage.saveSettings({ sync_splitGist: { isTrue: true } }, new Set(['sync_splitGist']));
            expect(stored.get(SHARED_STAMPS).sync_splitGist).toEqual({ at: NOW, seq: null });
            expect(await chosen()).toBe(true);
        });

        test('Reset to defaults lands it on but does not choose it', async () => {
            existing();
            await settingsStorage.saveSettings(
                { sync_splitGist: { isTrue: true }, chatCommands: { isTrue: false } },
                settingsStorage.SAVE_ALL_KEYS
            );
            expect(stored.get('json:script_settingsMap_shared').sync_splitGist.isTrue).toBe(true);
            expect(stored.get(STAMPS).chatCommands.at).toBe(NOW);
            expect(stored.get(STAMPS).sync_splitGist).toEqual({ at: 0, seq: null, system: true, fill: true });
            expect(await chosen()).toBe(false);
        });

        test('an imported map from a new install lands it on but does not choose it', async () => {
            existing();
            await settingsStorage.importSettings(
                JSON.stringify({
                    script_settingsMap_alice: { sync_splitGist: { isTrue: true }, chatCommands: { isTrue: false } },
                    script_settingsMap_shared: { sync_splitGist: { isTrue: true } },
                })
            );
            expect(stored.get(STAMPS).chatCommands.at).toBe(NOW);
            expect(await chosen()).toBe(false);
        });

        test('an earlier choice is not left standing over a value a whole-map write changed', async () => {
            existing();
            stored.set(SHARED_STAMPS, { sync_splitGist: { at: 5, seq: null } });
            await settingsStorage.saveSettings({ sync_splitGist: { isTrue: true } }, settingsStorage.SAVE_ALL_KEYS);
            expect(await chosen()).toBe(false);
        });

        test('a landed value loses a sync merge to a pin, an unstamped value and a real choice', async () => {
            // The same rule as v3.97.0's localStampWins (unchanged since): fill 0, pin 1, anything else 2
            const { localStampWins } = await import('../features/sync/sync-payload.js');
            existing();
            await settingsStorage.saveSettings({ sync_splitGist: { isTrue: true } }, settingsStorage.SAVE_ALL_KEYS);
            const landed = stored.get(STAMPS).sync_splitGist;
            const pin = { at: 0, seq: null, system: true, pin: true };
            expect(localStampWins(pin, landed)).toBe(true);
            expect(localStampWins(undefined, landed)).toBe(true);
            expect(localStampWins({ at: 3, seq: null }, landed)).toBe(true);
        });

        test('copying the sync setup to other characters lands it but does not choose it', async () => {
            existing();
            stored.set('json:script_settingsMap_bob', { chatCommands: { isTrue: true } });
            stored.set('json:toolasha_known_characters', [
                { id: 'alice', name: 'Alice' },
                { id: 'bob', name: 'Bob' },
            ]);
            await settingsStorage.copySettingEntriesToOtherCharacters({
                sync_splitGist: { id: 'sync_splitGist', type: 'checkbox', isTrue: true },
            });
            expect(stored.get('json:script_settingsMap_shared').sync_splitGist.isTrue).toBe(true);
            expect(stored.get(SHARED_STAMPS).sync_splitGist).toEqual({ at: 0, seq: null, system: true, fill: true });
            expect(await chosen()).toBe(false);
        });
    });

    test('the first scoped save stamps what it filled as fill and the dirty id as real', async () => {
        await settingsStorage.saveSettings(
            { chatCommands: { isTrue: true }, whatsNew_showPopup: { isTrue: true } },
            new Set(['chatCommands'])
        );

        const stamps = stored.get(STAMPS);
        expect(stamps.chatCommands).toEqual({ at: NOW, seq: null });
        expect(stamps.whatsNew_showPopup).toEqual({ at: 0, seq: null, system: true, fill: true });
    });

    test('a fill never replaces a stamp that exists, and a later real change replaces the fill', async () => {
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
        stored.set(STAMPS, { whatsNew_showPopup: { at: 7, seq: 1 } });
        await settingsStorage.saveSettings(
            { chatCommands: { isTrue: true }, whatsNew_showPopup: { isTrue: true }, other: { isTrue: true } },
            new Set(['chatCommands'])
        );
        expect(stored.get(STAMPS).whatsNew_showPopup).toEqual({ at: 7, seq: 1 });
        expect(stored.get(STAMPS).other.fill).toBe(true);

        await settingsStorage.saveSettings({ other: { isTrue: false } }, new Set(['other']));
        expect(stored.get(STAMPS).other).toEqual({ at: NOW, seq: null });
    });

    test('a save before settings load stamps the untouched defaults it writes as fill', async () => {
        const defaults = settingsStorage.buildDefaults();
        const shared = new Set(settingsStorage.sharedSettingIds());
        const [moved, untouched] = Object.keys(defaults).filter(
            (id) => defaults[id].type === 'checkbox' && !shared.has(id)
        );
        const settings = { ...defaults, [moved]: { ...defaults[moved], isTrue: !defaults[moved].isTrue } };

        await settingsStorage.saveSettingsKeepingStored(settings);

        const stamps = stored.get(STAMPS);
        expect(stamps[moved]).toEqual({ at: NOW, seq: null });
        expect(stamps[untouched]).toEqual({ at: 0, seq: null, system: true, fill: true });
    });

    test('a character seeded from the global template keeps the template fill and pin stamps', async () => {
        stored.set('json:script_settingsMap', { chatCommands: { isTrue: true }, whatsNew_showPopup: { isTrue: true } });
        stored.set('json:settings_changedAt_script_settingsMap', {
            whatsNew_showPopup: { at: 0, seq: null, system: true, fill: true },
        });

        await settingsStorage.loadSettings();

        expect(stored.get(STAMPS).whatsNew_showPopup).toEqual({ at: 0, seq: null, system: true, fill: true });
    });

    test('an account-wide setting is stamped beside the account-wide map too', async () => {
        await settingsStorage.saveSettings({ sync_auto: { isTrue: true } }, new Set(['sync_auto']));
        expect(stored.get('json:settings_changedAt_script_settingsMap_shared').sync_auto.at).toBe(NOW);
    });

    describe('two tabs saving at once', () => {
        /** A second tab: the same code over its own in-tab write queue, sharing the one stored database */
        const otherTab = () => Object.assign(Object.create(settingsStorage), { _writeQueue: Promise.resolve() });

        /** Web Locks with one holder at a time, like the browser's */
        const installLocks = () => {
            let tail = Promise.resolve();
            vi.stubGlobal('navigator', {
                locks: {
                    request: vi.fn((_name, _options, callback) => {
                        const run = tail.then(() => callback());
                        tail = run.catch(() => {});
                        return run;
                    }),
                },
            });
        };

        /** Every read and write takes a macrotask, so two tabs' reads really do overlap */
        const slowStorage = () => {
            const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
            const { tryGet, getJSON, setMany } = storage;
            const originals = [tryGet, getJSON, setMany].map((fn) => fn.getMockImplementation());
            for (const fn of [tryGet, getJSON, setMany]) {
                const real = fn.getMockImplementation();
                fn.mockImplementation(async (...args) => {
                    await wait();
                    return real(...args);
                });
            }
            return () => [tryGet, getJSON, setMany].forEach((fn, i) => fn.mockImplementation(originals[i]));
        };

        afterEach(() => {
            vi.unstubAllGlobals();
            vi.useFakeTimers({ toFake: ['Date'] });
        });

        test('both tabs’ settings and both change stamps survive', async () => {
            vi.useRealTimers();
            installLocks();
            stored.set('json:script_settingsMap_alice', {
                chatCommands: { isTrue: true },
                whatsNew_showPopup: { isTrue: true },
            });
            const restore = slowStorage();
            try {
                await Promise.all([
                    settingsStorage.saveSettings(
                        { chatCommands: { isTrue: false }, whatsNew_showPopup: { isTrue: true } },
                        new Set(['chatCommands'])
                    ),
                    otherTab().saveSettings(
                        { chatCommands: { isTrue: true }, whatsNew_showPopup: { isTrue: false } },
                        new Set(['whatsNew_showPopup'])
                    ),
                ]);
            } finally {
                restore();
            }

            const map = stored.get('json:script_settingsMap_alice');
            expect(map.chatCommands.isTrue).toBe(false);
            expect(map.whatsNew_showPopup.isTrue).toBe(false);
            const stamps = stored.get(STAMPS);
            expect(stamps.chatCommands.at).toBeGreaterThan(0);
            expect(stamps.whatsNew_showPopup.at).toBeGreaterThan(0);
        });

        test('a lock request that rejects before granting, for any reason, still saves', async () => {
            vi.useRealTimers();
            vi.stubGlobal('navigator', {
                locks: {
                    request: () => Promise.reject(Object.assign(new Error('bfcache'), { name: 'InvalidStateError' })),
                },
            });
            stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
            const saved = await settingsStorage.saveSettings(
                { chatCommands: { isTrue: false } },
                new Set(['chatCommands'])
            );
            expect(saved).toBe(true);
            expect(stored.get('json:script_settingsMap_alice').chatCommands.isTrue).toBe(false);
        });

        test('a lock that never grants does not lose the save', async () => {
            vi.useRealTimers();
            vi.stubGlobal('navigator', {
                locks: {
                    request: (_name, options) =>
                        new Promise((_resolve, reject) => {
                            options.signal.addEventListener('abort', () =>
                                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                            );
                        }),
                },
            });
            stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
            vi.useFakeTimers();
            const saved = settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, new Set(['chatCommands']));
            await vi.advanceTimersByTimeAsync(10001);
            expect(await saved).toBe(true);
            expect(stored.get('json:script_settingsMap_alice').chatCommands.isTrue).toBe(false);
        });
    });

    test('a save that did not land stamps nothing', async () => {
        outage.on = true;
        await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, new Set(['chatCommands']));
        outage.on = false;
        expect(stored.get(STAMPS)).toBeUndefined();
    });

    test('an import is a change made now: its maps are stamped now, and the file’s own stamps are not taken', async () => {
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });

        await settingsStorage.importSettings(
            JSON.stringify({
                script_settingsMap_alice: { chatCommands: { isTrue: false } },
                settings_changedAt_script_settingsMap_alice: { chatCommands: { at: 5, seq: 1 } },
            })
        );

        expect(stored.get(STAMPS)).toEqual({ chatCommands: { at: NOW, seq: null } });
    });

    test('copying another character’s settings stamps what it changed here', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        stored.set('json:script_settingsMap_alice', { chatCommands: { isTrue: true } });
        stored.set('json:script_settingsMap_bob', { chatCommands: { isTrue: false } });

        expect(await settingsStorage.copySettingsFromCharacter('bob')).toBe(true);
        expect(stored.get(STAMPS).chatCommands.at).toBe(NOW);
    });

    test('copying entries to the other characters stamps theirs', async () => {
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        stored.set('json:script_settingsMap_bob', { chatCommands: { isTrue: true } });

        await settingsStorage.copySettingEntriesToOtherCharacters({ chatCommands: { isTrue: false } });

        expect(stored.get('json:settings_changedAt_script_settingsMap_bob').chatCommands.at).toBe(NOW);
    });

    test('a key migration stamps what it rewrote as a system change, older than any person’s', async () => {
        stored.set('json:script_settingsMap_alice', { actionBar_showTimeRemaining: { isTrue: true } });
        stored.set(STAMPS, { actionBar_showTimeRemaining: { at: 7, seq: 2 } });

        await settingsStorage.loadSettings();

        expect(stored.get(STAMPS).actionBar_showTimeRemaining).toEqual({ at: 0, seq: null, system: true });
    });
});

describe('the defaults map can be stored', () => {
    const MAP = 'script_settingsMap_alice';
    const SHARED = 'script_settingsMap_shared';

    /** As IndexedDB does: a value it cannot clone fails the whole transaction */
    const storeLikeIndexedDb = () => {
        const passMany = storage.setMany.getMockImplementation();
        const passOne = storage.setJSON.getMockImplementation();
        storage.setMany.mockImplementation((entries, ...rest) => {
            try {
                structuredClone(entries);
            } catch {
                return Promise.resolve(false);
            }
            return passMany(entries, ...rest);
        });
        storage.setJSON.mockImplementation((key, value, ...rest) => {
            try {
                structuredClone(value);
            } catch {
                return Promise.resolve(false);
            }
            return passOne(key, value, ...rest);
        });
        return () => {
            storage.setMany.mockImplementation(passMany);
            storage.setJSON.mockImplementation(passOne);
        };
    };

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('nothing in it is something storage cannot clone', () => {
        expect(() => structuredClone(settingsStorage.buildDefaults())).not.toThrow();
    });

    test('a list worked out when the panel draws is left out, and a fixed list stays', () => {
        const defaults = settingsStorage.buildDefaults();
        expect(defaults.combatSim_defaultLoadout.options).toBeUndefined();
        expect(defaults.combatSim_defaultLoadout.value).toBe('');
        const withOptions = Object.values(defaults).filter((entry) => Array.isArray(entry.options));
        expect(withOptions.length).toBeGreaterThan(0);
    });

    test('Reset to defaults lands: the map, the account-wide settings and their stamps', async () => {
        const restore = storeLikeIndexedDb();
        try {
            stored.set(`json:${SHARED}`, {
                sync_gistId: { id: 'sync_gistId', type: 'text', value: 'kept-by-mistake' },
            });
            await settingsStorage.resetToDefaults();
            const ok = await settingsStorage.saveSettings(
                settingsStorage.buildDefaults(),
                settingsStorage.SAVE_ALL_KEYS
            );
            expect(ok).toBe(true);
            expect(stored.get(`json:${MAP}`).combatSim_defaultLoadout.value).toBe('');
            expect(stored.get(`json:${SHARED}`).sync_token.value).toBe('');
            expect(stored.get(`json:settings_changedAt_${MAP}`).combatSim_defaultLoadout.at).toBeGreaterThan(0);
        } finally {
            restore();
        }
    });

    test('a save before settings load lands too', async () => {
        const restore = storeLikeIndexedDb();
        try {
            expect(await settingsStorage.saveSettingsKeepingStored(settingsStorage.buildDefaults())).toBe(true);
            expect(stored.has(`json:${MAP}`)).toBe(true);
        } finally {
            restore();
        }
    });

    test('a setting whose list is a function still reads its stored choice', async () => {
        stored.set(`json:${MAP}`, { combatSim_defaultLoadout: { id: 'combatSim_defaultLoadout', value: 'Tank' } });
        const settings = await settingsStorage.loadSettings();
        expect(settings.combatSim_defaultLoadout.value).toBe('Tank');
    });
});

describe('every settings-map write lands with its stamps in one transaction', () => {
    const MAP = 'script_settingsMap_alice';
    const STAMPS = `settings_changedAt_${MAP}`;
    /** What a sync read would see after each write: every map id written, and the stamps beside it */
    let views;

    /**
     * Note the store after each write, and fail a lone write of a map or its stamps.
     * @param {Array<string>} maps - The map keys to watch
     */
    const watch = (maps) => {
        const passOne = storage.setJSON.getMockImplementation();
        const passMany = storage.setMany.getMockImplementation();
        const note = () => {
            for (const key of maps) {
                views.push({
                    key,
                    map: JSON.parse(JSON.stringify(stored.get(`json:${key}`) ?? null)),
                    stamps: JSON.parse(JSON.stringify(stored.get(`json:settings_changedAt_${key}`) ?? null)),
                });
            }
        };
        storage.setJSON.mockImplementation(async (key, ...rest) => {
            const answer = await passOne(key, ...rest);
            note();
            return answer;
        });
        storage.setMany.mockImplementation(async (...args) => {
            const answer = await passMany(...args);
            note();
            return answer;
        });
    };

    /** At no point did a read find a changed setting without its stamp */
    const neverTorn = (key, id) => {
        const seen = views.filter((view) => view.key === key && view.map?.[id]);
        expect(seen.length).toBeGreaterThan(0);
        for (const view of seen) expect(view.stamps?.[id]).toBeTruthy();
    };

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        views = [];
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    afterEach(() => {
        storage.setJSON.mockImplementation((key, value) => {
            if (outage.on) return Promise.resolve(false);
            stored.set(`json:${key}`, value);
            return Promise.resolve();
        });
        storage.setMany.mockImplementation((entries) => {
            if (outage.on) return Promise.resolve(false);
            for (const [key, value] of Object.entries(entries)) stored.set(`json:${key}`, value);
            return Promise.resolve(true);
        });
    });

    test('an import', async () => {
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        watch([MAP]);
        await settingsStorage.importSettings(JSON.stringify({ [MAP]: { chatCommands: { isTrue: false } } }));
        neverTorn(MAP, 'chatCommands');
        expect(stored.get(`json:${STAMPS}`).chatCommands.at).toBeGreaterThan(0);
    });

    test('an import of a map stored as JSON text writes the text and stamps what it stands for', async () => {
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        const text = JSON.stringify({ chatCommands: { isTrue: false } });
        await settingsStorage.importSettings(JSON.stringify({ [MAP]: text }));
        expect(stored.get(`json:${MAP}`)).toBe(text);
        expect(stored.get(`json:${STAMPS}`).chatCommands.at).toBeGreaterThan(0);
    });

    test('a refused import stamps nothing and stops', async () => {
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        storage.setMany.mockImplementationOnce(() => Promise.resolve(false));
        const result = await settingsStorage.importSettings(
            JSON.stringify({ [MAP]: { chatCommands: { isTrue: false } } })
        );
        expect(result).toBe(null);
        expect(stored.get(`json:${MAP}`)).toEqual({ chatCommands: { isTrue: true } });
        expect(stored.has(`json:${STAMPS}`)).toBe(false);
    });

    test('a replay of the same import moves no stamp', async () => {
        const file = JSON.stringify({ [MAP]: { chatCommands: { isTrue: false } } });
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        vi.useFakeTimers();
        try {
            vi.setSystemTime(1000);
            await settingsStorage.importSettings(file);
            vi.setSystemTime(2000);
            await settingsStorage.importSettings(file);
        } finally {
            vi.useRealTimers();
        }
        expect(stored.get(`json:${STAMPS}`).chatCommands.at).toBe(1000);
    });

    test('an import followed by a real change: the later change takes the stamp', async () => {
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        vi.useFakeTimers();
        try {
            vi.setSystemTime(1000);
            await settingsStorage.importSettings(JSON.stringify({ [MAP]: { chatCommands: { isTrue: false } } }));
            vi.setSystemTime(2000);
            await settingsStorage.saveSettings({ chatCommands: { isTrue: true } }, ['chatCommands']);
        } finally {
            vi.useRealTimers();
        }
        expect(stored.get(`json:${STAMPS}`).chatCommands.at).toBe(2000);
    });

    test('a key migration and a default rewrite', async () => {
        stored.set(`json:${MAP}`, {
            actionBar_showTimeRemaining: { isTrue: true },
            labyrinthPathUnknownMode: { value: 'clearable' },
        });
        watch([MAP]);
        await settingsStorage.loadSettings();
        neverTorn(MAP, 'actionBar_showTimeRemaining');
        const stamps = stored.get(`json:${STAMPS}`);
        expect(stamps.actionBar_showTimeRemaining).toEqual({ at: 0, seq: null, system: true });
        expect(stamps.labyrinthPathUnknownMode).toEqual({ at: 0, seq: null, system: true });
    });

    test('a pin, marked so a sync fold can tell it from a choice', async () => {
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        watch([MAP]);
        await settingsStorage.loadSettings();
        neverTorn(MAP, 'combatProfileButton');
        expect(stored.get(`json:${STAMPS}`).combatProfileButton).toEqual({ at: 0, seq: null, system: true, pin: true });
    });

    test('the seed from the global template, carrying its fill and pin stamps with it', async () => {
        stored.set('json:script_settingsMap', {
            chatCommands: { isTrue: true },
            combatProfileButton: { isTrue: false },
        });
        stored.set('json:settings_changedAt_script_settingsMap', {
            chatCommands: { at: 0, seq: null, system: true, fill: true },
            combatProfileButton: { at: 0, seq: null, system: true, pin: true },
        });
        watch([MAP]);
        await settingsStorage.loadSettings();
        neverTorn(MAP, 'chatCommands');
        const stamps = stored.get(`json:${STAMPS}`);
        expect(stamps.chatCommands.fill).toBe(true);
        expect(stamps.combatProfileButton.pin).toBe(true);
    });

    test('the carry-over to the account-wide map', async () => {
        const SHARED = 'script_settingsMap_shared';
        stored.set(`json:${MAP}`, { sync_token: { id: 'sync_token', type: 'text', value: 'abc' } });
        watch([SHARED]);
        await settingsStorage.migrateSharedSettings(MAP);
        const held = Object.keys(stored.get(`json:${SHARED}`) || {});
        expect(held.length).toBeGreaterThan(0);
        neverTorn(SHARED, held[0]);
    });

    test('a save before settings load, its filled-in defaults included', async () => {
        const map = settingsStorage.buildDefaults();
        const [moved, untouched] = Object.keys(map).filter((id) => map[id].type === 'checkbox');
        map[moved].isTrue = !map[moved].isTrue;
        watch([MAP]);
        expect(await settingsStorage.saveSettingsKeepingStored(map)).toBe(true);
        neverTorn(MAP, moved);
        neverTorn(MAP, untouched);
        expect(stored.get(`json:${STAMPS}`)[untouched].fill).toBe(true);
    });

    test('an ordinary save, its filled-in defaults included', async () => {
        watch([MAP]);
        await settingsStorage.saveSettings({ chatCommands: { isTrue: false }, whatsNew_showPopup: { isTrue: true } }, [
            'chatCommands',
        ]);
        neverTorn(MAP, 'chatCommands');
        neverTorn(MAP, 'whatsNew_showPopup');
    });

    test('the copies between characters', async () => {
        const BOB = 'script_settingsMap_bob';
        stored.set('json:known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        stored.set(`json:${BOB}`, { chatCommands: { isTrue: false } });
        watch([MAP, BOB]);

        expect(await settingsStorage.copySettingsFromCharacter('bob')).toBe(true);
        neverTorn(MAP, 'chatCommands');

        await settingsStorage.syncSettingsToAllCharacters({ chatCommands: { isTrue: true }, other: { value: 1 } });
        neverTorn(BOB, 'other');

        const { copied } = await settingsStorage.copySettingEntriesToOtherCharacters({ extra: { value: 2 } });
        expect(copied.map((character) => character.id)).toEqual(['bob']);
        neverTorn(BOB, 'extra');
    });

    test('a write with nothing to stamp stays a single write of the map', async () => {
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        storage.setMany.mockClear();
        storage.setJSON.mockClear();
        await settingsStorage.saveSettings({ chatCommands: { isTrue: true } }, ['chatCommands']);
        expect(storage.setMany).not.toHaveBeenCalled();
        expect(storage.setJSON.mock.calls.map(([key]) => key)).toContain(MAP);
    });

    test('a stamp that cannot be planned costs only the tie-break: the map still lands', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        stored.set(`json:${MAP}`, { chatCommands: { isTrue: true } });
        const pass = storage.tryGet.getMockImplementation();
        storage.tryGet.mockImplementation((key, ...rest) =>
            key === STAMPS ? Promise.reject(new Error('read failed')) : pass(key, ...rest)
        );
        try {
            await settingsStorage.importSettings(JSON.stringify({ [MAP]: { chatCommands: { isTrue: false } } }));
        } finally {
            storage.tryGet.mockImplementation(pass);
            error.mockRestore();
        }
        expect(stored.get(`json:${MAP}`)).toEqual({ chatCommands: { isTrue: false } });
    });

    describe('a stamp record that cannot be read', () => {
        const held = { other: { at: 1000, seq: 3 }, chatCommands: { at: 900, seq: 2 } };
        /** The stamp record answers "could not be read"; everything else, the map included, works */
        const stampReadFails = async (write) => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            const pass = storage.tryGet.getMockImplementation();
            storage.tryGet.mockImplementation((key, ...rest) =>
                key === STAMPS ? Promise.resolve(null) : pass(key, ...rest)
            );
            // As the real one does on a failed read: the default comes back and nobody is told
            const passJson = storage.getJSON.getMockImplementation();
            storage.getJSON.mockImplementation((key, area, fallback) =>
                key === STAMPS ? Promise.resolve(fallback) : passJson(key, area, fallback)
            );
            try {
                return await write();
            } finally {
                storage.tryGet.mockImplementation(pass);
                storage.getJSON.mockImplementation(passJson);
                error.mockRestore();
            }
        };

        beforeEach(() => {
            stored.set(`json:${MAP}`, { chatCommands: { isTrue: true }, other: { value: 1 } });
            stored.set(`json:${STAMPS}`, structuredClone(held));
        });

        test('a save lands the map alone and leaves every stamp as it was', async () => {
            const ok = await stampReadFails(() =>
                settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, ['chatCommands'])
            );
            expect(ok).toBe(true);
            expect(stored.get(`json:${MAP}`).chatCommands).toEqual({ isTrue: false });
            expect(stored.get(`json:${STAMPS}`)).toEqual(held);
        });

        test('an import and a migration do the same', async () => {
            await stampReadFails(() =>
                settingsStorage.importSettings(
                    JSON.stringify({ [MAP]: { chatCommands: { isTrue: false }, other: { value: 1 } } })
                )
            );
            expect(stored.get(`json:${STAMPS}`)).toEqual(held);

            stored.set(`json:${MAP}`, { actionBar_showTimeRemaining: { isTrue: true }, other: { value: 1 } });
            await stampReadFails(() => settingsStorage.loadSettings());
            expect(stored.get(`json:${MAP}`).actionBar_showTimeRemaining.value).toBe('both');
            expect(stored.get(`json:${STAMPS}`)).toEqual(held);
        });

        test('the next save, the read working again, stamps the change on top of what was kept', async () => {
            await stampReadFails(() =>
                settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, ['chatCommands'])
            );
            await settingsStorage.saveSettings({ chatCommands: { isTrue: true } }, ['chatCommands']);
            const stamps = stored.get(`json:${STAMPS}`);
            expect(stamps.other).toEqual(held.other);
            expect(stamps.chatCommands.at).toBeGreaterThan(900);
        });

        test('a stamp record with nothing stored is a fresh one, not a failure', async () => {
            stored.delete(`json:${STAMPS}`);
            await settingsStorage.saveSettings({ chatCommands: { isTrue: false } }, ['chatCommands']);
            expect(stored.get(`json:${STAMPS}`).chatCommands.at).toBeGreaterThan(0);
        });
    });
});

describe('change stamps through the real save path, as sync merges them', () => {
    const MAP = 'script_settingsMap_alice';
    const STAMPS_KEY = `settings_changedAt_${MAP}`;
    const T1 = Date.parse('2026-05-01T12:00:00.000Z');
    const T2 = Date.parse('2026-05-01T13:00:00.000Z');

    /** One device's settings store, swapped into the mocked storage */
    const device = () => new Map();
    const use = (dev) => {
        stored.clear();
        for (const [key, value] of dev) stored.set(key, value);
    };
    const keep = (dev) => {
        dev.clear();
        for (const [key, value] of stored) dev.set(key, value);
    };

    beforeEach(() => {
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a new setting A changed at t1 survives another device upgrading and toggling something else at t2', async () => {
        const { mergeForUpload } = await import('../features/sync/sync-payload.js');
        // Both devices' save files predate the new setting N (whatsNew_showPopup here)
        const old = { chatCommands: { id: 'chatCommands', type: 'checkbox', isTrue: true } };
        const a = device();
        const b = device();
        a.set(`json:${MAP}`, { ...old });
        b.set(`json:${MAP}`, { ...old });

        // A changes N off its default at t1
        use(a);
        vi.setSystemTime(new Date(T1));
        const mapA = { ...old, whatsNew_showPopup: { id: 'whatsNew_showPopup', type: 'checkbox', isTrue: false } };
        await settingsStorage.saveSettings(mapA, new Set(['whatsNew_showPopup']));
        keep(a);

        // B upgrades: its map gains N at the default, and the player toggles X at t2
        use(b);
        vi.setSystemTime(new Date(T2));
        const mapB = {
            chatCommands: { id: 'chatCommands', type: 'checkbox', isTrue: false },
            whatsNew_showPopup: { id: 'whatsNew_showPopup', type: 'checkbox', isTrue: true },
        };
        await settingsStorage.saveSettings(mapB, new Set(['chatCommands']));
        keep(b);

        // N filled in from its default is not B's choice: stamped as a fill, which loses to everything
        expect(b.get(`json:${STAMPS_KEY}`)).toEqual({
            chatCommands: { at: T2, seq: null },
            whatsNew_showPopup: { at: 0, seq: null, system: true, fill: true },
        });

        const payloadOf = (dev) =>
            JSON.stringify({
                formatVersion: 1,
                exportedAt: 'x',
                stores: { settings: { [MAP]: dev.get(`json:${MAP}`), [STAMPS_KEY]: dev.get(`json:${STAMPS_KEY}`) } },
            });
        // B's automatic push folds A's earlier push from the gist
        const merged = JSON.parse(mergeForUpload(payloadOf(b), payloadOf(a), null).text).stores.settings[MAP];
        expect(merged.whatsNew_showPopup.isTrue).toBe(false);
        expect(merged.chatCommands.isTrue).toBe(false);
    });

    test('a label or option list that changed between builds is not a change', async () => {
        stored.clear();
        vi.setSystemTime(new Date(T1));
        stored.set(`json:${MAP}`, { chatCommands: { id: 'chatCommands', desc: 'Old label', isTrue: true } });

        await settingsStorage.saveSettings(
            { chatCommands: { id: 'chatCommands', desc: 'New label', isTrue: true } },
            new Set(['chatCommands'])
        );

        expect(stored.get(`json:${STAMPS_KEY}`)).toBeUndefined();
    });
});

describe('the alchemy gold rate folds into the crafting plan gold/hr', () => {
    const KEY = 'script_settingsMap_alice';
    const STATE = `json:settings_key_migrations_applied_${KEY}`;
    const OLD = 'itemTooltip_alchemyInsteadGoldPerHour';
    const NEW = 'actionPanel_craftingPlanGoldPerHour';
    const num = (id, value) => ({ id, type: 'number', value });

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('only the old value set: copied over and the old key dropped', async () => {
        stored.set(`json:${KEY}`, { [OLD]: num(OLD, 3000000) });
        const settings = await settingsStorage.loadSettings();
        expect(settings[NEW].value).toBe(3000000);
        expect(stored.get(`json:${KEY}`)[OLD]).toBeUndefined();
        expect(stored.get(`json:${KEY}`)[NEW].value).toBe(3000000);
    });

    test('both set: the crafting value is kept', async () => {
        stored.set(`json:${KEY}`, { [OLD]: num(OLD, 3000000), [NEW]: num(NEW, 500000) });
        const settings = await settingsStorage.loadSettings();
        expect(settings[NEW].value).toBe(500000);
        expect(stored.get(`json:${KEY}`)[OLD]).toBeUndefined();
    });

    test('neither set: stays 0', async () => {
        stored.set(`json:${KEY}`, { [NEW]: num(NEW, 0) });
        const settings = await settingsStorage.loadSettings();
        expect(settings[NEW].value).toBe(0);
        expect(stored.get(`json:${KEY}`)[OLD]).toBeUndefined();
    });

    test('crafting stored as 0 and the old set: copied', async () => {
        stored.set(`json:${KEY}`, { [OLD]: num(OLD, 250000), [NEW]: num(NEW, 0) });
        const settings = await settingsStorage.loadSettings();
        expect(settings[NEW].value).toBe(250000);
    });

    test('runs once: a second load leaves a later choice alone', async () => {
        stored.set(`json:${KEY}`, { [OLD]: num(OLD, 3000000) });
        await settingsStorage.loadSettings();
        expect(stored.get(STATE)).toContain('timeValueGoldPerHour');
        const map = stored.get(`json:${KEY}`);
        map[NEW] = num(NEW, 0);
        map[OLD] = num(OLD, 9);
        const settings = await settingsStorage.loadSettings();
        expect(settings[NEW].value).toBe(0);
    });

    test('an old payload landing by import or sync is folded in on the next load', async () => {
        stored.set(STATE, ['timeValueGoldPerHour']);
        stored.set(`json:${KEY}`, { [OLD]: num(OLD, 750000) });
        await settingsStorage.reconcileKeyMigrationState([KEY]);
        const settings = await settingsStorage.loadSettings();
        expect(settings[NEW].value).toBe(750000);
    });
});

describe('SettingsStorage.importSettings of a custom-tab config', () => {
    beforeEach(() => {
        stored.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
    });

    test('stamps every restored tab as changed now, nested ones included', async () => {
        const before = Date.now();
        const result = await settingsStorage.importSettings(
            JSON.stringify({
                alice_inventoryTabs_config: {
                    version: 1,
                    tabs: [{ id: 'a', name: 'Gear', items: [], children: [{ id: 'k', items: [], children: [] }] }],
                },
            })
        );

        expect(result).toEqual({ imported: 1, skipped: 0 });
        const tabs = stored.get('json:alice_inventoryTabs_config').tabs;
        expect(tabs[0].updatedAt).toBeGreaterThanOrEqual(before);
        expect(tabs[0].children[0].updatedAt).toBeGreaterThanOrEqual(before);
    });

    test('stamps restored goals, watchlist rows and layouts as put on now, past the gist’s tombstones', async () => {
        const before = Date.now();
        await settingsStorage.importSettings(
            JSON.stringify({
                goalPlannerGoals_alice: [{ id: 'g', type: 'gold', amount: 1, createdAt: 5 }],
                watchlist_alice: { entries: [{ hrid: '/items/cheese', name: 'Cheese', source: null }], zones: {} },
                overlayLayouts: { Combat: { savedAt: 5, file: { tag: 'c' } } },
            })
        );

        const read = (key) => stored.get(`json:${key}`) ?? stored.get(key);
        expect(read('goalPlannerGoals_alice')?.[0]?.createdAt ?? 0).toBeGreaterThanOrEqual(before);
        expect(read('watchlist_alice')?.entries?.[0]?.addedAt ?? 0).toBeGreaterThanOrEqual(before);
        expect(read('overlayLayouts')?.Combat?.savedAt ?? 0).toBeGreaterThanOrEqual(before);
    });
});

describe('a settings map that cannot be read', () => {
    const MAP = 'script_settingsMap_alice';
    const STAMPS = 'settings_changedAt_script_settingsMap_alice';
    const SHARED = 'script_settingsMap_shared';
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** Keys whose every read fails: tryGet answers null, getJSON its default, as the real storage does */
    const unreadable = new Set();
    let passTryGet;
    let passGetJSON;
    let defaults;
    let real;
    // Newer than anything the gist holds: the stamps that would let a write of defaults win the next push
    const stamps = {
        chatCommands: { at: Date.parse('2026-11-30T00:00:00.000Z'), seq: 40 },
        xpTracker: { at: Date.parse('2026-11-29T00:00:00.000Z'), seq: 39 },
    };
    const damage = (key) => {
        unreadable.add(key);
        damaged.list.push({ store: 'settings', key });
    };
    /** The real map with one choice moved: what a session that loaded it holds after a change */
    const moved = () => ({
        ...structuredClone(real),
        chatCommands: { ...real.chatCommands, isTrue: !real.chatCommands.isTrue },
    });

    beforeEach(() => {
        stored.clear();
        outage.on = false;
        damaged.list = [];
        unreadable.clear();
        settingsStorage.currentCharacterId = 'alice';
        settingsStorage.currentCharacterName = 'Alice';
        config._dirtyKeys = new Set();
        config.settingsMap = {};
        config.characterSettingsLoaded = false;
        config.settingChangeCallbacks = {};
        config.settingsLoadedCallbacks = [];
        passTryGet = storage.tryGet.getMockImplementation();
        passGetJSON = storage.getJSON.getMockImplementation();
        storage.tryGet.mockImplementation((key, ...rest) =>
            unreadable.has(key) ? Promise.resolve(null) : passTryGet(key, ...rest)
        );
        storage.getJSON.mockImplementation((key, area, fallback) =>
            unreadable.has(key) ? Promise.resolve(fallback) : passGetJSON(key, area, fallback)
        );
        defaults = settingsStorage.buildDefaults();
        // The player's real choices: both moved off their defaults
        real = {
            chatCommands: { ...defaults.chatCommands, isTrue: !defaults.chatCommands.isTrue },
            xpTracker: { ...defaults.xpTracker, isTrue: !defaults.xpTracker.isTrue },
        };
        stored.set(`json:${MAP}`, structuredClone(real));
        stored.set(`json:${STAMPS}`, structuredClone(stamps));
        // The account-wide carry-over already done, so the only writes left are the ones under test
        stored.set('settings_shared_scope_v4', true);
    });

    afterEach(() => {
        storage.tryGet.mockImplementation(passTryGet);
        storage.getJSON.mockImplementation(passGetJSON);
        damaged.list = [];
        unreadable.clear();
    });

    test('damaged: config loads defaults, saves none of them, and the real map loads once readable', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        damage(MAP);
        try {
            await config.loadSettings();
            expect(config.characterSettingsLoaded).toBe(false);
            expect(config.getSetting('chatCommands')).toBe(defaults.chatCommands.isTrue);

            // A change this session, and a save of the whole map in hand: neither reaches the damaged record
            config.setSetting('xpTracker', defaults.xpTracker.isTrue);
            await settle();
            expect(await config.saveSettings()).toBe(false);
        } finally {
            warn.mockRestore();
        }
        expect(stored.get(`json:${MAP}`)).toEqual(real);
        expect(stored.get(`json:${STAMPS}`)).toEqual(stamps);

        // Readable again (re-pulled, or the read recovered): the player's settings, untouched
        unreadable.clear();
        damaged.list = [];
        await config.loadSettings();
        expect(config.characterSettingsLoaded).toBe(true);
        expect(config.getSetting('chatCommands')).toBe(real.chatCommands.isTrue);
    });

    test('two tabs: a stale map whose read fails for now never puts its old value under the other tab stamp', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        // Tab B loaded the map before tab A changed chatCommands; config never refreshes B's copy
        const staleB = structuredClone(real);
        const tabA = moved();
        expect(await settingsStorage.saveSettings(tabA, ['chatCommands'])).toBe(true);
        const stampA = stored.get(`json:${STAMPS}`).chatCommands;

        // B changes xpTracker while the stored map cannot be read for now
        staleB.xpTracker = { ...staleB.xpTracker, isTrue: !staleB.xpTracker.isTrue };
        unreadable.add(MAP);
        let ok;
        try {
            ok = await settingsStorage.saveSettings(staleB, ['xpTracker']);
        } finally {
            warn.mockRestore();
        }
        expect(ok).toBe(false);
        expect(stored.get(`json:${MAP}`).chatCommands).toEqual(tabA.chatCommands);

        // Readable again: B's change lands over A's map, which keeps A's value under A's stamp
        unreadable.clear();
        expect(await settingsStorage.saveSettings(staleB, ['xpTracker'])).toBe(true);
        expect(stored.get(`json:${MAP}`).chatCommands).toEqual(tabA.chatCommands);
        expect(stored.get(`json:${MAP}`).xpTracker).toEqual(staleB.xpTracker);
        expect(stored.get(`json:${STAMPS}`).chatCommands).toEqual(stampA);
    });

    test('a refused save keeps the edit, and config saves it again by itself once the map reads', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            await config.loadSettings();
            expect(config.characterSettingsLoaded).toBe(true);
            unreadable.add(MAP);
            config.setSetting('xpTracker', defaults.xpTracker.isTrue);
            await vi.advanceTimersByTimeAsync(0);
            expect(stored.get(`json:${MAP}`).xpTracker).toEqual(real.xpTracker);
            expect(config._dirtyKeys.has('xpTracker')).toBe(true);

            unreadable.clear();
            await vi.advanceTimersByTimeAsync(2000);
            expect(stored.get(`json:${MAP}`).xpTracker.isTrue).toBe(defaults.xpTracker.isTrue);
            expect(config._dirtyKeys.size).toBe(0);
        } finally {
            clearTimeout(config._saveRetryTimer);
            config._saveRetryTimer = null;
            config._saveRetryDelay = 0;
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    test('a retry left from a character switched away from does not keep the next character save from retrying', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            // First character: a refused save schedules its retry
            await config.loadSettings();
            unreadable.add(MAP);
            config.setSetting('xpTracker', defaults.xpTracker.isTrue);
            await vi.advanceTimersByTimeAsync(0);
            expect(config._saveRetryTimer).toBeTruthy();

            // A switch (a new load) before that retry fires, then this character's save is refused too
            unreadable.clear();
            await config.loadSettings();
            expect(config.characterSettingsLoaded).toBe(true);
            unreadable.add(MAP);
            config.setSetting('chatCommands', !real.chatCommands.isTrue);
            await vi.advanceTimersByTimeAsync(0);
            expect(config._dirtyKeys.has('chatCommands')).toBe(true);

            // Readable again: this character's edit lands with no further edit behind it
            unreadable.clear();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(stored.get(`json:${MAP}`).chatCommands.isTrue).toBe(!real.chatCommands.isTrue);
            expect(config._dirtyKeys.size).toBe(0);
        } finally {
            clearTimeout(config._saveRetryTimer);
            config._saveRetryTimer = null;
            config._saveRetryDelay = 0;
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    test('damaged after a working load: the real map in hand is written, other stamps kept', async () => {
        damage(MAP);
        const inHand = moved();
        const ok = await settingsStorage.saveSettings(inHand, ['chatCommands']);
        expect(ok).toBe(true);
        expect(stored.get(`json:${MAP}`)).toEqual(inHand);
        const written = stored.get(`json:${STAMPS}`);
        expect(written.xpTracker).toEqual(stamps.xpTracker);
        expect(written.chatCommands.at).toBeGreaterThan(stamps.chatCommands.at);
    });

    test('damaged, then reset by the player: the reset writes defaults as asked', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        damage(MAP);
        try {
            await config.loadSettings();
            await settingsStorage.resetToDefaults();
            // The delete clears the damage, as storage.delete does
            unreadable.clear();
            damaged.list = [];
            await config.resetToDefaults();
        } finally {
            warn.mockRestore();
        }
        expect(stored.get(`json:${MAP}`).chatCommands.isTrue).toBe(defaults.chatCommands.isTrue);
    });

    test('missing, not damaged: a new player still gets defaults and saves them', async () => {
        stored.delete(`json:${MAP}`);
        stored.delete(`json:${STAMPS}`);
        await config.loadSettings();
        expect(config.characterSettingsLoaded).toBe(true);
        config.setSetting('chatCommands', !defaults.chatCommands.isTrue);
        await settle();
        expect(stored.get(`json:${MAP}`).chatCommands.isTrue).toBe(!defaults.chatCommands.isTrue);
    });

    test('the account-wide carry-over decides nothing while another character map cannot be read', async () => {
        stored.delete('settings_shared_scope_v4');
        stored.set(`json:${MAP}`, { sync_token: { id: 'sync_token', type: 'text', value: 'abc' } });
        stored.set('json:script_settingsMap_bob', { sync_token: { id: 'sync_token', type: 'text', value: 'xyz' } });
        damage('script_settingsMap_bob');
        await settingsStorage.migrateSharedSettings(MAP);
        expect(stored.has(`json:${SHARED}`)).toBe(false);
        expect(stored.get('settings_shared_scope_v4')).toBeFalsy();

        // Readable again: the carry-over runs and sees both characters
        unreadable.clear();
        damaged.list = [];
        await settingsStorage.migrateSharedSettings(MAP);
        expect(stored.get(`json:${SHARED}`).sync_token.value).toBe('abc');
        expect(stored.get('settings_shared_scope_v4')).toBe(true);
    });
});

describe('readSharedSettingChoice', () => {
    const SHARED = 'script_settingsMap_shared';
    const STAMPS = `settings_changedAt_${SHARED}`;

    beforeEach(() => {
        stored.clear();
        outage.on = false;
    });

    test('another tab choosing off between the reads never pairs its stamp with the old on value', async () => {
        // The device-wide map holds an untouched default-on (a fill)
        stored.set(`json:${SHARED}`, { sync_splitGist: { id: 'sync_splitGist', value: true } });
        stored.set(`json:${STAMPS}`, { sync_splitGist: { at: 0, seq: null, system: true, fill: true } });
        // Another tab saves a choice of off the moment the map has been read on its own
        const real = storage.tryGet.getMockImplementation();
        storage.tryGet.mockImplementation((key) => {
            const answer = real(key);
            if (key === SHARED) {
                stored.set(`json:${SHARED}`, { sync_splitGist: { id: 'sync_splitGist', value: false } });
                stored.set(`json:${STAMPS}`, { sync_splitGist: { at: Date.now(), seq: 1 } });
            }
            return answer;
        });
        try {
            const choice = await settingsStorage.readSharedSettingChoice('sync_splitGist');
            // Either the old pair (on, not chosen) or the new one (off, chosen), never on + chosen
            expect(choice.readable).toBe(true);
            expect(choice.chosen && choice.entry?.value === true).toBe(false);
        } finally {
            storage.tryGet.mockImplementation(real);
        }
    });

    test('a read that fails is unreadable, never "not chosen"', async () => {
        outage.on = true;
        expect(await settingsStorage.readSharedSettingChoice('sync_splitGist')).toEqual({
            readable: false,
            entry: null,
            chosen: false,
        });
    });
});
