/**
 * Saved parties and the party roster are written back whole, so a field a newer build added has to survive being
 * read, folded and written by this one.
 */
import { describe, test, expect, vi } from 'vitest';
import { normalizeSavedParties, mergeSavedParties, renameParty, SAVED_PARTIES_KEY } from './party-saved.js';
import { normalizeRoster, mergeRoster } from './party-roster.js';

const disk = vi.hoisted(() => new Map());
vi.mock('../../core/storage.js', () => ({
    default: {
        update: async (key, change) => {
            const value = change(disk.get(key), disk.has(key));
            if (value !== undefined) disk.set(key, value);
            return { written: value !== undefined, value: disk.get(key) };
        },
        tryGet: async (key) => ({ found: disk.has(key), value: disk.get(key) }),
        get: async (key, store, fallback) => disk.get(key) ?? fallback,
    },
}));

const dto = {
    equipment: {},
    staminaLevel: 1,
    intelligenceLevel: 1,
    attackLevel: 1,
    meleeLevel: 1,
    defenseLevel: 1,
    rangedLevel: 1,
    magicLevel: 1,
};

const saved = (savedAt, extra) => ({
    savedAt,
    extra,
    parties: [{ id: 'p', name: 'Party', extra, updatedAt: savedAt, members: [{ name: 'Ann', dto, extra }] }],
});

const roster = (savedAt, extra) => ({
    savedAt,
    extra,
    entries: [{ id: 'e', name: 'Ann', dto, extra, updatedAt: savedAt }],
    builds: [{ id: 'b', name: 'Build', dto, extra, updatedAt: savedAt }],
});

describe("a newer build's fields", () => {
    test('survive reading a saved party record', () => {
        const read = normalizeSavedParties(saved(1, 'x'));
        expect([read.extra, read.parties[0].extra, read.parties[0].members[0].extra]).toEqual(['x', 'x', 'x']);
    });

    test('survive the sync fold of saved parties, the later record winning', () => {
        for (const [a, b] of [
            [saved(2, 'new'), saved(1, 'old')],
            [saved(1, 'old'), saved(2, 'new')],
        ]) {
            const folded = mergeSavedParties(a, b);
            expect([folded.extra, folded.parties[0].extra, folded.parties[0].members[0].extra]).toEqual([
                'new',
                'new',
                'new',
            ]);
        }
    });

    test('survive reading and folding the roster', () => {
        for (const read of [normalizeRoster(roster(2, 'new')), mergeRoster(roster(1, 'old'), roster(2, 'new'))]) {
            expect([read.extra, read.entries[0].extra, read.builds[0].extra]).toEqual(['new', 'new', 'new']);
        }
    });

    test('are still stored after a party is renamed', async () => {
        disk.set(SAVED_PARTIES_KEY, saved(1, 'x'));
        expect(await renameParty('p', 'Renamed')).toMatchObject({ ok: true });
        const stored = disk.get(SAVED_PARTIES_KEY);
        expect(stored.parties[0].name).toBe('Renamed');
        expect([stored.extra, stored.parties[0].extra, stored.parties[0].members[0].extra]).toEqual(['x', 'x', 'x']);
    });
});
