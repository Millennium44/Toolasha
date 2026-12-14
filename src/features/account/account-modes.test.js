/**
 * Each character's game mode, and the account totals it keeps apart.
 *
 * The failure this guards against is a Standard character's networth added to
 * an Iron Cow's; the one it must never cause is a stored mode lost or replaced
 * by an older one (another tab, a sync pull).
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ id: 'char-1', name: 'Main', mode: 'standard' }));
const db = vi.hoisted(() => ({ stores: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.id,
        getCurrentCharacterName: () => game.name,
        getCurrentCharacterGameMode: () => game.mode,
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, storeName, fallback = null) => db.stores[storeName]?.[key] ?? fallback,
        getJSON: async (key, storeName, fallback = null) => db.stores[storeName]?.[key] ?? fallback,
        set: async (key, value, storeName) => {
            db.stores[storeName] = db.stores[storeName] || {};
            db.stores[storeName][key] = value;
            return true;
        },
        // The real one reads and writes in one transaction: nothing lands between the two
        update: async (key, mutate, storeName) => {
            const before = db.stores[storeName]?.[key];
            const next = mutate(before, before !== undefined);
            if (next === undefined) return { written: false, value: before };
            db.stores[storeName] = db.stores[storeName] || {};
            db.stores[storeName][key] = next;
            return { written: true, value: next };
        },
        getAllKeys: async (storeName) => Object.keys(db.stores[storeName] || {}),
        getAll: async (storeName) => ({ ...(db.stores[storeName] || {}) }),
    },
}));

vi.mock('../../utils/toast.js', () => ({ showToast: () => null }));

const { ACCOUNT_MODES_KEY, mergeAccountModes, recordCurrentCharacterMode, readAccountModes, modeGroup } =
    await import('./account-modes.js');
const { readAccount, clearAccountCache } = await import('./account-data.js');
const { mergeForKey, isLiveSafeKey } = await import('../../utils/sync-merge-registry.js');

const HOUR = 60 * 60 * 1000;
const NOW = 1_000_000_000;

beforeEach(() => {
    db.stores = {};
    game.id = 'char-1';
    game.name = 'Main';
    game.mode = 'standard';
    clearAccountCache();
});

/**
 * Seed networth series for several characters, each with two readings.
 * @param {Object<string, number>} totals - id → last total
 */
function seedNetworth(totals) {
    db.stores.networthHistory = {};
    for (const [id, total] of Object.entries(totals)) {
        db.stores.networthHistory[`networth_${id}`] = [
            { t: NOW - 30 * HOUR, total },
            { t: NOW - HOUR, total },
        ];
    }
}

/** @returns {Object<string, Object>} The account's groups by name */
const groups = (account) => Object.fromEntries(account.modeGroups.map((group) => [group.group, group]));

describe('the totals split by game mode', () => {
    test('Standard and Iron Cow characters are never added together', async () => {
        seedNetworth({ 'char-1': 1_000, ic1: 300, ic2: 200, std2: 50 });
        db.stores.settings = {
            [ACCOUNT_MODES_KEY]: { ic1: { mode: 'ironcow', at: NOW - HOUR } },
            // Recorded before the stamped map existed: still the game's word
            toolasha_characterGameModes: { ic2: 'legacy_ironcow', std2: 'standard' },
        };

        const account = await readAccount(NOW);
        const byGroup = groups(account);

        expect(account.modeGroups.map((group) => group.group)).toEqual(['standard', 'ironcow']);
        expect(byGroup.standard.total).toBe(1_050);
        expect(byGroup.standard.ids.sort()).toEqual(['char-1', 'std2']);
        expect(byGroup.ironcow.total).toBe(500);
        expect(byGroup.ironcow.combined.at(-1).total).toBe(500);
        expect(byGroup.standard.combined.at(-1).total).toBe(1_050);
        expect(account).not.toHaveProperty('combined');
    });

    test('a character with no recorded mode is shown apart, last, and in neither total', async () => {
        seedNetworth({ 'char-1': 1_000, ic1: 300, mystery: 9_999 });
        db.stores.settings = { [ACCOUNT_MODES_KEY]: { ic1: { mode: 'ironcow', at: NOW } } };

        const account = await readAccount(NOW);
        const byGroup = groups(account);

        expect(account.modeGroups.map((group) => group.group)).toEqual(['standard', 'ironcow', 'unknown']);
        expect(byGroup.unknown.ids).toEqual(['mystery']);
        expect(byGroup.standard.total).toBe(1_000);
        expect(byGroup.ironcow.total).toBe(300);
        expect(account.characters.find((row) => row.id === 'mystery').modeGroup).toBe('unknown');
    });

    test('a group whose characters have no networth history has no total, never a zero', async () => {
        seedNetworth({ 'char-1': 1_000 });
        db.stores.queueSnapshots = { queueSnapshot_ic9: { characterId: 'ic9', characterName: 'Cow', timestamp: NOW } };
        db.stores.settings = { [ACCOUNT_MODES_KEY]: { ic9: { mode: 'ironcow', at: NOW } } };

        const ironcow = groups(await readAccount(NOW)).ironcow;

        expect(ironcow.total).toBeNull();
        expect(ironcow.counted).toBe(0);
    });

    test('the logged-in character’s live mode beats what is stored for it', async () => {
        seedNetworth({ 'char-1': 1_000 });
        db.stores.settings = { [ACCOUNT_MODES_KEY]: { 'char-1': { mode: 'ironcow', at: NOW + HOUR } } };

        const account = await readAccount(NOW);

        expect(account.modeGroups.map((group) => group.group)).toEqual(['standard']);
    });

    test('a mode not recognized is a group of its own, not folded into Standard', () => {
        expect(modeGroup('standard')).toBe('standard');
        expect(modeGroup('/game_modes/standard')).toBe('standard');
        expect(modeGroup('ironcow')).toBe('ironcow');
        expect(modeGroup('legacy_ironcow')).toBe('ironcow');
        expect(modeGroup('hardcore')).toBe('hardcore');
        expect(modeGroup('')).toBe('unknown');
        expect(modeGroup(null)).toBe('unknown');
    });
});

describe('recording the mode', () => {
    test('two tabs recording different characters at once both keep theirs', async () => {
        db.stores.settings = { [ACCOUNT_MODES_KEY]: { old: { mode: 'standard', at: 1 } } };

        game.id = 'a';
        game.mode = 'standard';
        const first = recordCurrentCharacterMode(NOW);
        game.id = 'b';
        game.mode = 'ironcow';
        const second = recordCurrentCharacterMode(NOW + 1);
        await Promise.all([first, second]);

        expect(db.stores.settings[ACCOUNT_MODES_KEY]).toEqual({
            old: { mode: 'standard', at: 1 },
            a: { mode: 'standard', at: NOW },
            b: { mode: 'ironcow', at: NOW + 1 },
        });
    });

    test('an unchanged mode writes nothing', async () => {
        db.stores.settings = { [ACCOUNT_MODES_KEY]: { 'char-1': { mode: 'standard', at: 5 } } };
        await recordCurrentCharacterMode(NOW);
        expect(db.stores.settings[ACCOUNT_MODES_KEY]['char-1']).toEqual({ mode: 'standard', at: 5 });
    });

    test('no mode from the game yet records nothing and guesses nothing', async () => {
        game.mode = null;
        expect(await recordCurrentCharacterMode(NOW)).toBeNull();
        expect(db.stores.settings?.[ACCOUNT_MODES_KEY]).toBeUndefined();
    });

    test('a numeric id from the game is stored as the text every other key uses', async () => {
        game.id = 30404;
        await recordCurrentCharacterMode(NOW);
        expect(db.stores.settings[ACCOUNT_MODES_KEY]).toEqual({ 30404: { mode: 'standard', at: NOW } });
        expect(Object.keys(db.stores.settings[ACCOUNT_MODES_KEY])).toEqual(['30404']);
    });

    test('the live mode replaces a stale stored one, stamped past an entry from a clock running ahead', async () => {
        db.stores.settings = { [ACCOUNT_MODES_KEY]: { 'char-1': { mode: 'ironcow', at: NOW + HOUR } } };

        await recordCurrentCharacterMode(NOW);

        const entry = db.stores.settings[ACCOUNT_MODES_KEY]['char-1'];
        expect(entry.mode).toBe('standard');
        expect(entry.at).toBeGreaterThan(NOW + HOUR);
        // A later fold with the stale copy keeps the live word
        expect(
            mergeAccountModes(db.stores.settings[ACCOUNT_MODES_KEY], { 'char-1': { mode: 'ironcow', at: NOW + HOUR } })[
                'char-1'
            ].mode
        ).toBe('standard');
    });

    test('the stamped map wins over the older unstamped one when they disagree', async () => {
        db.stores.settings = {
            [ACCOUNT_MODES_KEY]: { x: { mode: 'standard', at: NOW } },
            toolasha_characterGameModes: { x: 'ironcow', y: 'ironcow' },
        };
        expect(await readAccountModes()).toEqual({ x: 'standard', y: 'ironcow' });
    });
});

describe('the sync merge', () => {
    const merge = mergeForKey('settings', ACCOUNT_MODES_KEY)?.merge;

    test('is registered for the key, and a pull may land under a running page', () => {
        expect(typeof merge).toBe('function');
        expect(isLiveSafeKey('settings', ACCOUNT_MODES_KEY)).toBe(true);
    });

    test('two devices that each added a character both keep theirs', () => {
        const deviceA = { a: { mode: 'standard', at: 10 }, shared: { mode: 'ironcow', at: 5 } };
        const deviceB = { b: { mode: 'ironcow', at: 20 }, shared: { mode: 'ironcow', at: 7 } };

        expect(merge(deviceA, deviceB)).toEqual({
            a: { mode: 'standard', at: 10 },
            b: { mode: 'ironcow', at: 20 },
            shared: { mode: 'ironcow', at: 7 },
        });
        expect(Object.keys(merge(deviceB, deviceA)).sort()).toEqual(['a', 'b', 'shared']);
    });

    test('a stale record never replaces a newer one, from either side', () => {
        const newer = { x: { mode: 'standard', at: 200 } };
        const stale = { x: { mode: 'ironcow', at: 100 } };

        expect(merge(newer, stale).x.mode).toBe('standard');
        expect(merge(stale, newer).x.mode).toBe('standard');
    });

    test('an entry that cannot be read never beats one that can, and nothing is dropped', () => {
        const good = { x: { mode: 'ironcow', at: 1 } };
        const junk = { x: 'ironcow', y: { mode: '', at: 9 } };

        expect(merge(good, junk).x).toEqual({ mode: 'ironcow', at: 1 });
        expect(merge(junk, good).x).toEqual({ mode: 'ironcow', at: 1 });
        expect(merge(good, junk)).toHaveProperty('y');
        expect(merge(null, good)).toEqual(good);
        expect(merge(good, null)).toEqual(good);
    });

    test('an entry carrying a field a newer build added keeps it', () => {
        const local = { x: { mode: 'standard', at: 1 } };
        const incoming = { x: { mode: 'standard', at: 2, source: 'later-build' } };
        expect(merge(local, incoming).x.source).toBe('later-build');
    });
});
