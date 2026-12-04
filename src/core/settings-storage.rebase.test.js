/**
 * A settings save is rebased onto what is stored when it writes.
 *
 * The save reads its base map, plans its stamps (more awaits), then writes. A sync pull's import that commits
 * in between must keep the values it brought for every id the save did not touch.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const stored = new Map();
/** Runs once when the stamps key is read, which a save does after reading its base map */
const during = { run: null };

vi.mock('./storage.js', () => {
    const read = (key) => {
        const value = stored.get(key);
        return value === undefined ? { found: false, value: null } : { found: true, value: structuredClone(value) };
    };
    return {
        default: {
            tryGet: vi.fn(async (key) => {
                const result = read(key);
                if (key.startsWith('settings_changedAt_') && during.run) {
                    const run = during.run;
                    during.run = null;
                    run();
                }
                return result;
            }),
            get: vi.fn(async (key, _area, fallback) => stored.get(key) ?? fallback),
            getJSON: vi.fn(async (key, _area, fallback) => stored.get(key) ?? fallback),
            parseJSON: vi.fn((raw, _key, fallback) => (raw == null ? fallback : raw)),
            setJSON: vi.fn(async (key, value) => void stored.set(key, structuredClone(value)) || true),
            setMany: vi.fn(async (entries) => {
                for (const [key, value] of Object.entries(entries)) stored.set(key, structuredClone(value));
                return true;
            }),
            // One coherent read-modify-write, as the real store's
            updateMany: vi.fn(async (_area, keys, mutate) => {
                const values = Object.fromEntries(keys.map((key) => [key, structuredClone(stored.get(key))]));
                const entries = mutate(values);
                for (const [key, value] of Object.entries(entries || {})) stored.set(key, structuredClone(value));
                return { values, written: Object.keys(entries || {}) };
            }),
            getAll: vi.fn(async () => ({})),
            isRestorePending: vi.fn(() => false),
        },
    };
});
vi.mock('./data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'alice', getCurrentCharacterName: () => 'Alice' },
}));

const { default: settingsStorage } = await import('./settings-storage.js');

const MAP = 'script_settingsMap_alice';
const STAMPS = 'settings_changedAt_script_settingsMap_alice';
const on = (id, isTrue) => ({ id, type: 'checkbox', isTrue });

beforeEach(() => {
    stored.clear();
    during.run = null;
    settingsStorage.currentCharacterId = 'alice';
    settingsStorage.currentCharacterName = 'Alice';
});

describe('a save that straddles a pull', () => {
    test('keeps the values the pull brought for the ids it did not change, and writes its own', async () => {
        stored.set(MAP, {
            chat_24hrTimestamps: on('chat_24hrTimestamps', false),
            chat_profileLink: on('chat_profileLink', false),
        });
        stored.set(STAMPS, { chat_profileLink: { at: 1, seq: null } });
        // The pull's import commits after the save read its base and before the save writes
        during.run = () => {
            stored.set(MAP, {
                chat_24hrTimestamps: on('chat_24hrTimestamps', false),
                chat_profileLink: on('chat_profileLink', true),
            });
            stored.set(STAMPS, { chat_profileLink: { at: 99, seq: 4 } });
        };

        const mine = {
            chat_24hrTimestamps: on('chat_24hrTimestamps', true),
            // Memory still holds the pre-pull value of the id this save did not touch
            chat_profileLink: on('chat_profileLink', false),
        };
        expect(await settingsStorage.saveSettings(mine, new Set(['chat_24hrTimestamps']))).toBe(true);

        expect(stored.get(MAP).chat_24hrTimestamps.isTrue).toBe(true);
        expect(stored.get(MAP).chat_profileLink.isTrue).toBe(true);
        expect(stored.get(STAMPS).chat_profileLink).toEqual({ at: 99, seq: 4 });
        expect(stored.get(STAMPS).chat_24hrTimestamps.at).toBeGreaterThan(0);
    });

    test('a default the stored map lacked is not filled over a value a pull stored meanwhile', async () => {
        // The stored map has no chat_profileLink; this build's defaults would fill it
        stored.set(MAP, { chat_24hrTimestamps: on('chat_24hrTimestamps', false) });
        stored.set(STAMPS, {});
        during.run = () => {
            stored.set(MAP, {
                chat_24hrTimestamps: on('chat_24hrTimestamps', false),
                chat_profileLink: on('chat_profileLink', true),
            });
            stored.set(STAMPS, { chat_profileLink: { at: 99, seq: 4 } });
        };

        const mine = {
            chat_24hrTimestamps: on('chat_24hrTimestamps', true),
            chat_profileLink: on('chat_profileLink', false),
        };
        expect(await settingsStorage.saveSettings(mine, new Set(['chat_24hrTimestamps']))).toBe(true);

        expect(stored.get(MAP).chat_24hrTimestamps.isTrue).toBe(true);
        expect(stored.get(MAP).chat_profileLink.isTrue).toBe(true);
        expect(stored.get(STAMPS).chat_profileLink).toEqual({ at: 99, seq: 4 });
    });
});
