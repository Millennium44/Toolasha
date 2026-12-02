/**
 * The activity records latch on almost every pull (another device re-saves a character's projection each
 * minute). They now fold by `observedAt` and are live-safe: a pull is merged by the registry, and a save folds
 * under what is stored when its write lands, so neither a newer pulled observation nor this device's newer one
 * is lost to the other.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const db = vi.hoisted(() => ({ data: new Map() }));

vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key, storeName, defaultValue = null) => {
            const value = db.data.get(storeName)?.get(key);
            return value === undefined ? defaultValue : value;
        },
        setJSON: async (key, value, storeName) => {
            if (!db.data.has(storeName)) db.data.set(storeName, new Map());
            db.data.get(storeName).set(key, value);
            return true;
        },
    },
}));

const { saveCharacterActivity, loadCharacterActivity, mergeCharacterActivity } =
    await import('./character-activity-storage.js');
const { mergeForKey, isLiveSafeKey } = await import('../../utils/sync-merge-registry.js');

const record = (observedAt, extra = {}) => ({ version: 1, characterId: '1', observedAt, ...extra });

beforeEach(() => {
    db.data = new Map();
});

describe('the registered merge', () => {
    test('covers character records and account preferences, live-safe', () => {
        for (const key of ['character_1', 'accountPreferences']) {
            expect(mergeForKey('characterActivityStatus', key)).toBeTruthy();
            expect(isLiveSafeKey('characterActivityStatus', key)).toBe(true);
        }
    });

    test('the newer observation wins whichever side it is on, and a tie goes to the incoming copy', () => {
        const older = record(1000, { n: 'older' });
        const newer = record(2000, { n: 'newer' });
        expect(mergeCharacterActivity(older, newer)).toBe(newer);
        expect(mergeCharacterActivity(newer, older)).toBe(newer);
        const tie = record(2000, { n: 'tie' });
        expect(mergeCharacterActivity(newer, tie)).toBe(tie);
    });

    test('a pull keeps this device’s account preferences, an upload takes the incoming copy', () => {
        const registration = mergeForKey('characterActivityStatus', 'accountPreferences');
        const mine = { enabled: true, dateFormat: 'MM-DD', timeFormat: '24h' };
        const theirs = { enabled: true, dateFormat: 'DD-MM', timeFormat: 'auto' };
        // No stamp on either side: the contract's incoming-wins fold, and the pull's local-wins fold
        expect(registration.merge(mine, theirs)).toBe(theirs);
        expect(registration.mergeForPull(mine, theirs)).toBe(mine);
    });

    test('empty local, empty incoming and unstamped records do not throw', () => {
        const r = record(5);
        expect(mergeCharacterActivity(undefined, r)).toBe(r);
        expect(mergeCharacterActivity(r, undefined)).toBe(r);
        expect(mergeCharacterActivity(r, { version: 1 })).toBe(r);
        expect(mergeCharacterActivity({ version: 1 }, r)).toBe(r);
    });

    test('a pull folds a newer record over this device’s, keeps a newer local one, and a tie goes to the incoming', () => {
        const registration = mergeForKey('characterActivityStatus', 'character_1');
        expect(registration.mergeForPull(record(1000), record(2000, { n: 'theirs' })).n).toBe('theirs');
        expect(registration.mergeForPull(record(3000, { n: 'mine' }), record(2000)).n).toBe('mine');
        expect(registration.mergeForPull(record(2000, { n: 'mine' }), record(2000, { n: 'theirs' })).n).toBe('theirs');
    });
});

describe('a save', () => {
    test('writes this device’s fresh record, and a first save lands', async () => {
        await saveCharacterActivity('1', { observedAt: 4000, n: 'first' });
        expect((await loadCharacterActivity('1')).n).toBe('first');
        await saveCharacterActivity('1', { observedAt: 6000, n: 'second' });
        expect((await loadCharacterActivity('1')).n).toBe('second');
    });
});
