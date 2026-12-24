import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const settings = vi.hoisted(() => ({ enabled: false }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback = false) =>
            key === 'combatSim_rememberUpgradeResults' ? settings.enabled : fallback,
    },
}));

const store = vi.hoisted(() => ({ data: {} }));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_char1`,
    writeScoped: vi.fn(async (key, value) => {
        store.data[key] = value;
        return true;
    }),
    // The scoped key first, then the bare one, a stored null counting as absent: the real readScoped's order
    readScoped: vi.fn(async (key, _store, def = null) => store.data[`${key}_char1`] ?? store.data[key] ?? def),
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        set: vi.fn(async (key, value) => {
            store.data[key] = value;
            return true;
        }),
        delete: vi.fn(async (key) => {
            delete store.data[key];
            return true;
        }),
    },
}));

import {
    saveUpgradeResults,
    loadUpgradeResults,
    clearUpgradeResults,
    rememberUpgradeResultsEnabled,
} from './upgrade-results-store.js';
import { laterSavedAtWins } from './sim-sync-keys.js';

const KEY = 'combatSimUpgradeResults';
const sampleResults = () => ({ baseline: { dps: 1 }, results: [{ candidate: { type: 'tier' }, cost: 5 }] });

describe('upgrade-results-store', () => {
    beforeEach(() => {
        globalThis.GM_info = { script: { version: '9.9.9' } };
        settings.enabled = false;
        store.data = {};
    });

    afterEach(() => {
        delete globalThis.GM_info;
    });

    test('does not save when the option is off', async () => {
        await saveUpgradeResults(KEY, sampleResults());
        expect(store.data[KEY]).toBeUndefined();
    });

    test('saves a wrapped payload with a timestamp when the option is on', async () => {
        settings.enabled = true;
        await saveUpgradeResults(KEY, sampleResults());
        expect(store.data[KEY]).toBeTruthy();
        expect(store.data[KEY].data.results).toHaveLength(1);
        expect(typeof store.data[KEY].savedAt).toBe('number');
        expect(store.data[KEY].scriptVersion).toBe('9.9.9+patch+tal');
    });

    test('does not save an empty result set', async () => {
        settings.enabled = true;
        await saveUpgradeResults(KEY, { baseline: {}, results: [] });
        expect(store.data[KEY]).toBeUndefined();
    });

    test('saves and loads an empty result whose Ability order stamp says the pass finished', async () => {
        settings.enabled = true;
        const stamped = { baseline: {}, results: [], abilityOrder: { ran: true, expected: 0, stopped: false } };
        await saveUpgradeResults(KEY, stamped);
        expect(store.data[KEY].data.abilityOrder.ran).toBe(true);
        const payload = await loadUpgradeResults(KEY);
        expect(payload.data.abilityOrder.expected).toBe(0);
    });

    test('a stopped Ability order stamp with no rows saves nothing and loads as nothing', async () => {
        settings.enabled = true;
        const stopped = { baseline: {}, results: [], abilityOrder: { ran: true, expected: 6, stopped: true } };
        await saveUpgradeResults(KEY, stopped);
        expect(store.data[KEY]).toBeUndefined();
        store.data[KEY] = { data: stopped, savedAt: 1, scriptVersion: '9.9.9+patch+tal' };
        expect(await loadUpgradeResults(KEY)).toBeNull();
    });

    test('load returns null when the option is off, even with a stored payload', async () => {
        store.data[KEY] = { data: sampleResults(), savedAt: 123, scriptVersion: '9.9.9+patch+tal' };
        expect(await loadUpgradeResults(KEY)).toBeNull();
    });

    test('load returns the payload when the option is on', async () => {
        settings.enabled = true;
        store.data[KEY] = { data: sampleResults(), savedAt: 123, scriptVersion: '9.9.9+patch+tal' };
        const payload = await loadUpgradeResults(KEY);
        expect(payload.savedAt).toBe(123);
        expect(payload.data.results).toHaveLength(1);
    });

    test('load returns null for an empty stored result set', async () => {
        settings.enabled = true;
        store.data[KEY] = { data: { results: [] }, savedAt: 1, scriptVersion: '9.9.9+patch+tal' };
        expect(await loadUpgradeResults(KEY)).toBeNull();
    });

    test('load rejects results from another build or before version stamps', async () => {
        settings.enabled = true;
        store.data[KEY] = { data: sampleResults(), savedAt: 123, scriptVersion: '9.9.8' };
        expect(await loadUpgradeResults(KEY)).toBeNull();

        store.data[KEY] = { data: sampleResults(), savedAt: 123 };
        expect(await loadUpgradeResults(KEY)).toBeNull();
    });

    test('two sims keep separate keys', async () => {
        settings.enabled = true;
        await saveUpgradeResults('combatSimUpgradeResults', sampleResults());
        await saveUpgradeResults('labSimUpgradeResults', sampleResults());
        expect(store.data['combatSimUpgradeResults']).toBeTruthy();
        expect(store.data['labSimUpgradeResults']).toBeTruthy();
    });

    test('rememberUpgradeResultsEnabled reflects the setting', () => {
        settings.enabled = true;
        expect(rememberUpgradeResultsEnabled()).toBe(true);
        settings.enabled = false;
        expect(rememberUpgradeResultsEnabled()).toBe(false);
    });

    test("clearUpgradeResults clears this character's scoped key to a dated empty record, which loads as nothing", async () => {
        settings.enabled = true;
        store.data[`${KEY}_char1`] = { data: sampleResults(), savedAt: 1, scriptVersion: '9.9.9+patch+tal' };
        expect(await loadUpgradeResults(KEY)).not.toBeNull();
        await clearUpgradeResults(KEY);
        // Not a delete (the gist keeps a deleted key) and not null (a pull does not fold a local null):
        // a record later than the run it clears, so the sync's later-save fold keeps the clear
        const cleared = store.data[`${KEY}_char1`];
        expect(cleared).toEqual({ savedAt: expect.any(Number), cleared: true });
        expect(laterSavedAtWins(cleared, { data: sampleResults(), savedAt: 1 })).toBe(cleared);
        expect(await loadUpgradeResults(KEY)).toBeNull();
    });

    test("clearUpgradeResults leaves the other sim's key untouched", async () => {
        store.data[`${KEY}_char1`] = { data: sampleResults(), savedAt: 1 };
        store.data['labSimUpgradeResults_char1'] = { data: sampleResults(), savedAt: 1 };
        await clearUpgradeResults(KEY);
        expect(store.data['labSimUpgradeResults_char1']).toBeTruthy();
    });

    test('clearUpgradeResults swallows a storage failure rather than throwing', async () => {
        const storageModule = await import('../../core/storage.js');
        storageModule.default.set.mockRejectedValueOnce(new Error('boom'));
        await expect(clearUpgradeResults(KEY)).resolves.toBeUndefined();
    });
});
