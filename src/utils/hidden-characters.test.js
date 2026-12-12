import { describe, test, expect, beforeEach, vi } from 'vitest';

const db = vi.hoisted(() => ({ data: {}, failRead: false, failWrite: false }));

vi.mock('../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, _store, fallback) => {
            if (db.failRead) throw new Error('read failed');
            return key in db.data ? db.data[key] : fallback;
        }),
        // One read-modify-write, as the real one is: nothing lands between the read and the write
        update: vi.fn(async (key, mutate) => {
            if (db.failWrite) return null;
            const next = mutate(db.data[key], key in db.data);
            if (next === undefined) return { written: false, value: db.data[key] };
            db.data[key] = next;
            return { written: true, value: next };
        }),
    },
}));

const { HIDDEN_CHARACTERS_KEY, readHiddenCharacters, hideCharacter, showAllCharacters, isHiddenNow } =
    await import('./hidden-characters.js');

beforeEach(() => {
    db.data = {};
    db.failRead = false;
    db.failWrite = false;
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('hidden characters', () => {
    test('hiding stores one entry per character, by string id', async () => {
        expect(await hideCharacter(7, 1000)).toBe(true);
        expect(await readHiddenCharacters()).toEqual({ 7: 1000 });
        expect(db.data[HIDDEN_CHARACTERS_KEY]).toEqual({ 7: 1000 });
    });

    test('two tabs hiding different characters keep both', async () => {
        await Promise.all([hideCharacter('7', 1000), hideCharacter('8', 2000)]);
        expect(await readHiddenCharacters()).toEqual({ 7: 1000, 8: 2000 });
    });

    test('Show clears every entry', async () => {
        await hideCharacter('7', 1000);
        await hideCharacter('8', 1000);
        expect(await showAllCharacters()).toBe(true);
        expect(await readHiddenCharacters()).toEqual({});
    });

    test('a failed read answers nobody, so nobody is hidden by mistake', async () => {
        await hideCharacter('7', 1000);
        db.failRead = true;
        expect(await readHiddenCharacters()).toEqual({});
    });

    test('a failed write reports false and stores nothing', async () => {
        db.failWrite = true;
        expect(await hideCharacter('7', 1000)).toBe(false);
        expect(await showAllCharacters()).toBe(false);
        expect(db.data).toEqual({});
    });

    test('a damaged record reads as nobody hidden', async () => {
        db.data[HIDDEN_CHARACTERS_KEY] = ['7', { 8: 'x' }];
        expect(await readHiddenCharacters()).toEqual({});
    });

    test('hidden until the character has activity later than when it was hidden', () => {
        const hidden = { 7: 1000 };
        expect(isHiddenNow(hidden, '7', 500)).toBe(true);
        expect(isHiddenNow(hidden, '7', 1000)).toBe(true);
        expect(isHiddenNow(hidden, '7', null)).toBe(true);
        expect(isHiddenNow(hidden, '7', 1001)).toBe(false);
        expect(isHiddenNow(hidden, 8, 0)).toBe(false);
    });
});
