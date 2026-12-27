/**
 * The saved-session store both meter boards file finished sessions into.
 *
 * What matters: what survives eviction (ten recent, thirty starred), that a
 * fuller reading of one session replaces it without losing its star or name,
 * that a game-totals reading is never replaced by a stream one, that every
 * write lands under the character it names, and that a list read which
 * finishes after a character switch is not shown for the next character.
 */

import { afterEach, describe, test, expect, beforeEach, vi } from 'vitest';

const opts = vi.hoisted(() => ({ characterId: 'A', stored: new Map(), gate: null, settings: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback = false) => opts.settings[key] ?? fallback,
        getSettingValue: (_key, fallback) => fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => opts.characterId } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            if (opts.gate) await opts.gate;
            // As the real one does: a failed read answers the default
            return opts.stored.has(key) && !opts.tryGetFails ? opts.stored.get(key) : fallback;
        },
        // A folding write is handed what is stored when it lands, as the real one is
        set: async (key, value, _store, _immediate, options) => {
            opts.stored.set(key, options?.fold ? (options.fold(opts.stored.get(key), value) ?? value) : value);
            return true;
        },
        delete: async (key) => opts.stored.delete(key),
        tryGetAllKeys: async () => [...opts.stored.keys()],
        tryGet: async (key) => {
            if (opts.gate) await opts.gate;
            if (opts.tryGetFails) return null;
            return opts.stored.has(key) ? { found: true, value: opts.stored.get(key) } : { found: false, value: null };
        },
    },
}));

const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const {
    MAX_FAVOURITES,
    MAX_RECENT,
    cachedHistoryIndex,
    deleteEntry,
    ensureHistoryLoaded,
    fitEntry,
    formatSessionDuration,
    getHistoryEntry,
    historyEnabled,
    historyEntryKey,
    historyIndexKey,
    historyListHTML,
    loadHistoryIndex,
    renameEntry,
    saveHistoryEntry,
    setFavourite,
    trimIndex,
    mergeHistoryIndex,
    DELETION_TTL_MS,
    _resetMeterHistory,
} = await import('./meter-history.js');

/** A small combat body */
const entry = (id, endedAt, extra = {}) => ({
    id,
    type: 'combat',
    startedAt: endedAt - 60_000,
    endedAt,
    seconds: 60,
    basis: 'stream',
    summary: { label: `Zone ${id}`, total: 1000, perSecond: 16 },
    dealt: { players: [{ name: 'Abe', damage: 1000 }] },
    ...extra,
});

beforeEach(() => {
    opts.characterId = 'A';
    opts.stored = new Map();
    opts.gate = null;
    opts.settings = {};
    _resetMeterHistory();
});

describe('what is kept', () => {
    test('the ten newest unstarred and every starred one up to thirty', () => {
        const index = [
            ...Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, endedAt: i })),
            ...Array.from({ length: 32 }, (_, i) => ({ id: `f${i}`, endedAt: i, favourite: true })),
        ];
        const { kept, dropped } = trimIndex(index);
        expect(kept.filter((summary) => !summary.favourite)).toHaveLength(MAX_RECENT);
        expect(kept.filter((summary) => summary.favourite)).toHaveLength(MAX_FAVOURITES);
        expect(dropped.map((summary) => summary.id).sort()).toEqual(['f0', 'f1', 'r0', 'r1']);
        // Newest first
        expect(kept[0].endedAt).toBe(31);
    });

    test('an eleventh session evicts the oldest body, and a starred one outlives it', async () => {
        await saveHistoryEntry(entry('e0', 1000), 'A');
        await saveHistoryEntry(entry('e1', 2000), 'A');
        expect((await setFavourite('combat', 'e1', true, 'A')).ok).toBe(true);
        for (let i = 2; i <= 11; i++) await saveHistoryEntry(entry(`e${i}`, 1000 * (i + 1)), 'A');

        const ids = (await loadHistoryIndex('combat', 'A')).map((summary) => summary.id);
        expect(ids).toContain('e1');
        expect(ids).not.toContain('e0');
        expect(ids).toHaveLength(MAX_RECENT + 1);
        expect(opts.stored.has(historyEntryKey('A', 'combat', 'e0'))).toBe(false);
        expect(opts.stored.has(historyEntryKey('A', 'combat', 'e1'))).toBe(true);
    });

    test('a thirty-first star is refused rather than pushing an old favourite out', async () => {
        opts.stored.set(historyIndexKey('A', 'combat'), [
            ...Array.from({ length: 30 }, (_, i) => ({ id: `f${i}`, endedAt: i, favourite: true })),
            { id: 'plain', endedAt: 99, favourite: false },
        ]);
        expect(await setFavourite('combat', 'plain', true, 'A')).toEqual({ ok: false, reason: 'full' });
        const index = await loadHistoryIndex('combat', 'A');
        expect(index.filter((summary) => summary.favourite)).toHaveLength(30);
    });
});

describe('a list storage could not read', () => {
    const KEY = () => historyIndexKey('A', 'combat');

    beforeEach(() => {
        opts.stored.set(KEY(), [
            { id: 'old', type: 'combat', endedAt: 1000, favourite: true, name: 'Best run' },
            { id: 'older', type: 'combat', endedAt: 500, favourite: false },
        ]);
        opts.stored.set(historyEntryKey('A', 'combat', 'old'), entry('old', 1000));
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        opts.tryGetFails = false;
        vi.restoreAllMocks();
    });

    test('is not taken for an empty one and written over by the next finished session', async () => {
        const before = structuredClone(opts.stored);
        opts.tryGetFails = true;
        await loadHistoryIndex('combat', 'A');
        expect(await saveHistoryEntry(entry('new', 2000), 'A')).toBeNull();
        expect((await renameEntry('combat', 'old', 'x', 'A')).ok).toBe(false);
        expect(await deleteEntry('combat', 'old', 'A')).toBe(false);
        expect(opts.stored).toEqual(before);

        // Storage answers again: the next save adds to the list, with nothing lost
        opts.tryGetFails = false;
        expect(await saveHistoryEntry(entry('next', 3000), 'A')).not.toBeNull();
        const index = await loadHistoryIndex('combat', 'A');
        expect(index.map((summary) => summary.id)).toEqual(['next', 'old', 'older']);
        expect(index[1]).toMatchObject({ favourite: true, name: 'Best run' });
    });

    test('is not redrawn in a loop, and is read again at the next draw', async () => {
        opts.tryGetFails = true;
        const redraw = vi.fn();
        await ensureHistoryLoaded('combat', redraw);
        expect(redraw).not.toHaveBeenCalled();
        expect(cachedHistoryIndex('combat', 'A')).toBeNull();

        opts.tryGetFails = false;
        await ensureHistoryLoaded('combat', redraw);
        expect(redraw).toHaveBeenCalledTimes(1);
        expect(cachedHistoryIndex('combat', 'A')).toHaveLength(2);
    });
});

describe('saving', () => {
    test('files the body and its summary under the character named, not the one logged in', async () => {
        opts.characterId = 'B';
        const summary = await saveHistoryEntry(entry('s1', 5000), 'A');
        expect(summary).toMatchObject({ id: 's1', label: 'Zone s1', total: 1000, favourite: false, name: null });
        expect(opts.stored.has(historyEntryKey('A', 'combat', 's1'))).toBe(true);
        expect(await loadHistoryIndex('combat', 'A')).toHaveLength(1);
        expect(await loadHistoryIndex('combat', 'B')).toHaveLength(0);
        expect((await getHistoryEntry('combat', 's1', 'A')).dealt.players[0].name).toBe('Abe');
    });

    test('the same session saved again replaces it and keeps its star and name', async () => {
        await saveHistoryEntry(entry('s1', 5000), 'A');
        await setFavourite('combat', 's1', true, 'A');
        await renameEntry('combat', 's1', '  Boss   run ', 'A');
        await saveHistoryEntry(entry('s1', 9000, { summary: { label: 'Zone s1', total: 4000 } }), 'A');

        const index = await loadHistoryIndex('combat', 'A');
        expect(index).toHaveLength(1);
        expect(index[0]).toMatchObject({ total: 4000, favourite: true, name: 'Boss run' });
    });

    test('a stream reading never replaces one restated in the game’s totals', async () => {
        await saveHistoryEntry(entry('t1', 5000, { type: 'trial', basis: 'game' }), 'A');
        expect(await saveHistoryEntry(entry('t1', 6000, { type: 'trial', basis: 'stream' }), 'A')).toBeNull();
        expect((await loadHistoryIndex('trial', 'A'))[0].basis).toBe('game');
    });

    test('a save and a rename landing together both survive', async () => {
        await saveHistoryEntry(entry('a', 1000), 'A');
        await Promise.all([saveHistoryEntry(entry('b', 2000), 'A'), renameEntry('combat', 'a', 'Named', 'A')]);
        const index = await loadHistoryIndex('combat', 'A');
        expect(index.map((summary) => summary.id)).toEqual(['b', 'a']);
        expect(index[1].name).toBe('Named');
    });

    test('delete removes the body and the summary, starred or not', async () => {
        await saveHistoryEntry(entry('d', 1000), 'A');
        await setFavourite('combat', 'd', true, 'A');
        expect(await deleteEntry('combat', 'd', 'A')).toBe(true);
        expect(await loadHistoryIndex('combat', 'A')).toEqual([]);
        expect(opts.stored.has(historyEntryKey('A', 'combat', 'd'))).toBe(false);
        expect(await deleteEntry('combat', 'd', 'A')).toBe(false);
    });

    test('an empty name goes back to the automatic label', async () => {
        await saveHistoryEntry(entry('n', 1000), 'A');
        await renameEntry('combat', 'n', 'Something', 'A');
        await renameEntry('combat', 'n', '   ', 'A');
        expect((await loadHistoryIndex('combat', 'A'))[0].name).toBeNull();
    });

    test('the setting is on unless it has been switched off', () => {
        expect(historyEnabled()).toBe(true);
        opts.settings.combatMeterHistory = false;
        expect(historyEnabled()).toBe(false);
    });
});

describe('the size guard', () => {
    test('a small body is cloned untouched', () => {
        const body = entry('x', 1);
        const fitted = fitEntry(body);
        expect(fitted).toEqual(body);
        expect(fitted).not.toBe(body);
        expect(fitted.trimmed).toBeUndefined();
    });

    test('a large one sheds per-enemy ability rows first', () => {
        const body = entry('x', 1, {
            dealt: {
                players: [
                    {
                        name: 'Abe',
                        abilities: [{ action: 'auto', damage: 5 }],
                        enemies: [{ name: 'Rat', abilities: Array.from({ length: 400 }, () => ({ action: 'auto' })) }],
                    },
                ],
            },
        });
        const fitted = fitEntry(body, 3000);
        expect(fitted.trimmed).toEqual(['per-enemy ability rows']);
        expect(fitted.dealt.players[0].enemies[0].abilities).toBeUndefined();
        expect(fitted.dealt.players[0].abilities).toHaveLength(1);
    });

    test('one that cannot be made to fit is refused, and nothing is written', async () => {
        const body = entry('huge', 1, { blob: 'y'.repeat(10_000) });
        expect(fitEntry(body, 5000)).toBeNull();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const big = entry('huge', 1, { blob: 'y'.repeat(500_000) });
        expect(await saveHistoryEntry(big, 'A')).toBeNull();
        expect(opts.stored.size).toBe(0);
    });
});

describe('the list', () => {
    test('a read that finishes after a character switch is not drawn for the next character', async () => {
        opts.stored.set(historyIndexKey('A', 'combat'), [{ id: 'x', endedAt: 1, label: 'Mine' }]);
        let release;
        opts.gate = new Promise((resolve) => {
            release = resolve;
        });
        const redraw = vi.fn();
        const reading = ensureHistoryLoaded('combat', redraw);
        opts.characterId = 'B';
        release();
        await reading;

        expect(redraw).not.toHaveBeenCalled();
        expect(cachedHistoryIndex('combat')).toBeNull();
        expect(cachedHistoryIndex('combat', 'A')).toHaveLength(1);
    });

    test('draws each saved session with its controls, and escapes names off the wire', () => {
        const index = [
            { id: 'a', endedAt: 1, seconds: 725, label: 'Swamp', name: '<b>mine</b>', total: 12_000, perSecond: 16 },
            { id: 'b', endedAt: 2, seconds: 45, label: 'Cave', total: 800, perSecond: null, favourite: true },
        ];
        const html = historyListHTML(index, { type: 'combat', confirming: 'b' });
        expect(html).toContain('&lt;b&gt;mine&lt;/b&gt;');
        expect(html).not.toContain('<b>mine</b>');
        expect(html).toContain('12m 05s');
        expect(html).toContain('★');
        expect(html).toContain('Delete?');
        expect(html).toContain('data-history-copy="a"');
        expect(historyListHTML(index, { type: 'combat', renaming: 'a' })).toContain('data-history-label="a"');
    });

    test('says when it is reading, and when there is nothing', () => {
        expect(historyListHTML(null, { type: 'trial' })).toContain('Reading saved sessions');
        expect(historyListHTML([], { type: 'trial' })).toContain('Nothing saved yet');
    });

    test('durations read as a person says them', () => {
        expect(formatSessionDuration(45)).toBe('45s');
        expect(formatSessionDuration(725)).toBe('12m 05s');
        expect(formatSessionDuration(3720)).toBe('1h 02m');
    });
});

describe('orphaned bodies', () => {
    const orphan = historyEntryKey('A', 'combat', 'combat_1');

    test('a body the index never listed is deleted at the save after the read that found it', async () => {
        opts.stored.set(orphan, entry('combat_1', 1_000));
        await loadHistoryIndex('combat', 'A');
        // Found, not yet deleted: another tab may be about to list it
        expect(opts.stored.has(orphan)).toBe(true);

        // No index had ever been written, so this save cannot say the body is unlisted
        await saveHistoryEntry(entry('combat_9', 9_000), 'A');
        expect(opts.stored.has(orphan)).toBe(true);

        await saveHistoryEntry(entry('combat_10', 10_000), 'A');
        expect(opts.stored.has(orphan)).toBe(false);
        expect(opts.stored.has(historyEntryKey('A', 'combat', 'combat_9'))).toBe(true);
    });

    test('the save whose own first read found it does not delete it', async () => {
        opts.stored.set(orphan, entry('combat_1', 1_000));
        await saveHistoryEntry(entry('combat_9', 9_000), 'A');
        expect(opts.stored.has(orphan)).toBe(true);
        await saveHistoryEntry(entry('combat_10', 10_000), 'A');
        expect(opts.stored.has(orphan)).toBe(false);
    });

    test('a body another tab listed in the meantime stays', async () => {
        opts.stored.set(orphan, entry('combat_1', 1_000));
        await loadHistoryIndex('combat', 'A');
        // The other tab's index write lands after this tab's read
        opts.stored.set(historyIndexKey('A', 'combat'), [{ id: 'combat_1', type: 'combat', endedAt: 1_000 }]);

        await saveHistoryEntry(entry('combat_9', 9_000), 'A');
        expect(opts.stored.has(orphan)).toBe(true);
    });

    test('an index that cannot be read at the save deletes nothing', async () => {
        opts.stored.set(orphan, entry('combat_1', 1_000));
        await loadHistoryIndex('combat', 'A');
        opts.tryGetFails = true;
        try {
            await saveHistoryEntry(entry('combat_9', 9_000), 'A');
        } finally {
            opts.tryGetFails = false;
        }
        expect(opts.stored.has(orphan)).toBe(true);
    });

    test("another character's and another type's bodies are not this index's orphans", async () => {
        const other = historyEntryKey('B', 'combat', 'combat_1');
        const trial = historyEntryKey('A', 'trial', 'trial_x_1');
        opts.stored.set(other, entry('combat_1', 1_000));
        opts.stored.set(trial, { ...entry('trial_x_1', 1_000), type: 'trial' });
        await loadHistoryIndex('combat', 'A');
        await saveHistoryEntry(entry('combat_9', 9_000), 'A');
        expect(opts.stored.has(other)).toBe(true);
        expect(opts.stored.has(trial)).toBe(true);
    });
});

describe('two devices’ indexes fold together', () => {
    const NOW = Date.UTC(2026, 9, 9);
    const summary = (id, endedAt, extra = {}) => ({
        id,
        type: 'combat',
        endedAt,
        basis: 'stream',
        favourite: false,
        name: null,
        ...extra,
    });
    const ids = (index) => index.filter((entry) => entry.id).map((entry) => entry.id);

    test('a session either side holds is kept, newest first', () => {
        const merged = mergeHistoryIndex([summary('a', 3), summary('s', 1)], [summary('b', 2), summary('s', 1)], NOW);
        expect(ids(merged)).toEqual(['a', 'b', 's']);
    });

    test('starred on either side stays starred, and the starred cap holds', () => {
        const starred = (from, count) =>
            Array.from({ length: count }, (_, i) => summary(`f${from + i}`, from + i, { favourite: true }));
        const merged = mergeHistoryIndex(
            [...starred(0, 20), summary('x', 100)],
            [...starred(20, 20), summary('x', 100, { favourite: false })],
            NOW
        );
        expect(merged.filter((entry) => entry.favourite)).toHaveLength(MAX_FAVOURITES);
        expect(merged.find((entry) => entry.id === 'x').favourite).toBe(false);
        const one = mergeHistoryIndex([summary('x', 1, { favourite: true })], [summary('x', 1)], NOW);
        expect(one[0].favourite).toBe(true);
    });

    describe('an explicit edit beats a stale copy', () => {
        test('an unstar beats a stale star, either way round', () => {
            const unstarred = summary('x', 1, { favourite: false, favouriteAt: 200 });
            const stale = summary('x', 1, { favourite: true, favouriteAt: 100 });
            expect(mergeHistoryIndex([unstarred], [stale], NOW)[0].favourite).toBe(false);
            expect(mergeHistoryIndex([stale], [unstarred], NOW)[0].favourite).toBe(false);
        });

        test('a cleared name beats a stale name, either way round', () => {
            const cleared = summary('x', 1, { name: null, nameAt: 200 });
            const stale = summary('x', 1, { name: 'Old', nameAt: 100 });
            expect(mergeHistoryIndex([cleared], [stale], NOW)[0].name).toBeNull();
            expect(mergeHistoryIndex([stale], [cleared], NOW)[0].name).toBeNull();
        });

        test('a newer star beats an older unstar, and the stamp survives the fold', () => {
            const starred = summary('x', 1, { favourite: true, favouriteAt: 300 });
            const older = summary('x', 1, { favourite: false, favouriteAt: 100 });
            const merged = mergeHistoryIndex([older], [starred], NOW)[0];
            expect(merged.favourite).toBe(true);
            expect(merged.favouriteAt).toBe(300);
        });

        test('a stamped edit beats an unstamped copy', () => {
            const unstarred = summary('x', 1, { favourite: false, favouriteAt: 5 });
            expect(mergeHistoryIndex([unstarred], [summary('x', 1, { favourite: true })], NOW)[0].favourite).toBe(
                false
            );
        });

        test('entries with no stamps fold as before', () => {
            const merged = mergeHistoryIndex(
                [summary('x', 1, { favourite: true, name: 'A' })],
                [summary('x', 1, { favourite: false, name: null })],
                NOW
            )[0];
            expect(merged.favourite).toBe(true);
            expect(merged.name).toBe('A');
        });
    });

    test('the unstarred cap holds over both sides', () => {
        const side = (from) => Array.from({ length: 8 }, (_, i) => summary(`s${from + i}`, from + i));
        expect(ids(mergeHistoryIndex(side(0), side(100), NOW))).toHaveLength(MAX_RECENT);
    });

    test('a game-totals reading is not replaced by a stream one', () => {
        const merged = mergeHistoryIndex([summary('x', 1, { basis: 'game', total: 9 })], [summary('x', 1)], NOW);
        expect(merged[0].basis).toBe('game');
    });

    test('a deleted session stays out until its marker ages away', () => {
        const local = [summary('a', 3), { deleted: { b: NOW - 1000 } }];
        const merged = mergeHistoryIndex(local, [summary('a', 3), summary('b', 2)], NOW);
        expect(ids(merged)).toEqual(['a']);
        expect(merged.at(-1)).toEqual({ deleted: { b: NOW - 1000 } });

        const later = NOW + DELETION_TTL_MS + 1;
        // A pull keeps this device's own marker as stored (its next index write ages it out)
        expect(ids(mergeHistoryIndex(local, [summary('b', 2)], later))).toEqual(['a']);
        // The other side's expired marker is not news; an upload ages both sides
        const theirs = [summary('b', 2), { deleted: { b: NOW - 1000 } }];
        expect(ids(mergeHistoryIndex([summary('a', 3)], theirs, later))).toEqual(['a', 'b']);
        expect(mergeHistoryIndex([summary('a', 3)], theirs, later).at(-1)).not.toHaveProperty('deleted');
        expect(ids(mergeHistoryIndex(local, [summary('b', 2)], later, { forUpload: true }))).toEqual(['a', 'b']);
    });

    describe('one session saved twice: the later save wins, whichever side holds it', () => {
        const older = summary('x', 100, { total: 10, savedAt: 1000 });
        const fuller = summary('x', 160, { total: 99, savedAt: 2000 });
        const registered = mergeForKey('combatExport', 'meterHistoryIndex_A_combat');

        test('through the registered pull fold and merge, both argument orders', () => {
            for (const [local, gist] of [
                [
                    [fuller, summary('y', 50)],
                    [older, summary('y', 50)],
                ],
                [
                    [older, summary('y', 50)],
                    [fuller, summary('y', 50)],
                ],
            ]) {
                for (const folded of [
                    registered.foldPull(structuredClone(local), structuredClone(gist), {}),
                    registered.merge(structuredClone(local), structuredClone(gist)),
                    registered.merge(structuredClone(gist), structuredClone(local)),
                ]) {
                    const x = folded.find((held) => held.id === 'x');
                    expect(x.total).toBe(99);
                    expect(x.endedAt).toBe(160);
                    expect(ids(folded)).toEqual(['x', 'y']);
                }
            }
        });

        test('this device’s fuller re-save is not put back by the gist’s older summary on a pull', () => {
            const local = [fuller, summary('a', 300), summary('b', 200)];
            const gist = [older, summary('a', 300), summary('b', 200)];
            expect(registered.foldPull(local, gist, {}).find((held) => held.id === 'x')).toEqual(fuller);
        });

        test('a game-totals reading still beats a later stream save', () => {
            const game = summary('x', 100, { basis: 'game', total: 7, savedAt: 1000 });
            expect(mergeHistoryIndex([game], [fuller], NOW)[0].basis).toBe('game');
            expect(mergeHistoryIndex([fuller], [game], NOW)[0].basis).toBe('game');
        });

        test('summaries without a stamp fold as before: the incoming side wins', () => {
            const a = summary('x', 100, { total: 1 });
            const b = summary('x', 100, { total: 2 });
            expect(mergeHistoryIndex([a], [b], NOW)[0].total).toBe(2);
            expect(mergeHistoryIndex([b], [a], NOW)[0].total).toBe(1);
        });

        test('a stamped summary beats an unstamped one from an older build, whichever side holds it', () => {
            const legacy = summary('x', 100, { total: 1 });
            const stamped = summary('x', 160, { total: 9, savedAt: 5 });
            for (const folded of [
                mergeHistoryIndex([stamped], [legacy], NOW),
                mergeHistoryIndex([legacy], [stamped], NOW),
                registered.foldPull([stamped], [legacy], {}),
            ]) {
                expect(folded[0]).toMatchObject({ total: 9, endedAt: 160, savedAt: 5 });
            }
        });

        test('a saved session carries the stamp', async () => {
            await saveHistoryEntry(entry('s1', Date.now()), 'A');
            const stored = [...opts.stored.entries()].find(([key]) => key.includes('Index'))?.[1];
            expect(stored.find((held) => held.id === 's1').savedAt).toBeGreaterThan(0);
            const body = opts.stored.get(historyEntryKey('A', 'combat', 's1'));
            expect(body.savedAt).toBe(stored.find((held) => held.id === 's1').savedAt);
        });
    });

    describe('folding this device’s own earlier upload changes nothing', () => {
        const registered = mergeForKey('combatExport', 'meterHistoryIndex_A_combat');
        const day = 24 * 60 * 60 * 1000;
        const own = (index) => registered.foldPull(index, structuredClone(index), {});

        test('a marker past its age, still in the stored index until the next write', () => {
            const stored = [
                summary('a', 3),
                summary('b', 2),
                summary('c', 1),
                { deleted: { old1: Date.now() - 100 * day, old2: Date.now() - 95 * day, fresh: Date.now() - day } },
            ];
            expect(own(stored)).toEqual(stored);
            expect(registered.merge(stored, structuredClone(stored))).toEqual(stored);
        });

        test('more than the cap of recent sessions after an unstar, which does not trim', () => {
            const stored = Array.from({ length: MAX_RECENT + 3 }, (_, i) => summary(`s${i}`, 100 - i));
            expect(own(stored)).toEqual(stored);
        });

        test('a session only the other side has still folds in, and the cap then holds', () => {
            const stored = Array.from({ length: MAX_RECENT + 3 }, (_, i) => summary(`s${i}`, 100 - i));
            const merged = registered.foldPull(stored, [summary('new', 500)], {});
            expect(ids(merged)).toHaveLength(MAX_RECENT);
            expect(ids(merged)[0]).toBe('new');
        });

        test('a deletion the other side holds is still honored', () => {
            const stored = [summary('a', 3), summary('b', 2)];
            const theirs = [summary('a', 3), { deleted: { b: Date.now() - day } }];
            expect(ids(registered.foldPull(stored, theirs, {}))).toEqual(['a']);
        });
    });

    test('an older build’s bare index folds, and anything else is taken whole', () => {
        expect(ids(mergeHistoryIndex([summary('a', 1)], [summary('b', 2)], NOW))).toEqual(['b', 'a']);
        expect(mergeHistoryIndex(null, [summary('b', 2)], NOW)).toEqual([summary('b', 2)]);
    });
});

describe('sessions listed since this page read the index', () => {
    const KEY = historyIndexKey('A', 'combat');
    const storedIds = () =>
        opts.stored
            .get(KEY)
            .filter((element) => element.id)
            .map((element) => element.id);
    /** Another tab, or a sync pull, lists one more session and stores its body */
    const listElsewhere = (id, endedAt, extra = {}) => {
        const summary = { id, type: 'combat', endedAt, favourite: false, name: null, savedAt: endedAt, ...extra };
        opts.stored.set(KEY, [summary, ...structuredClone(opts.stored.get(KEY))]);
        opts.stored.set(historyEntryKey('A', 'combat', id), entry(id, endedAt));
    };

    beforeEach(async () => {
        await saveHistoryEntry(entry('mine1', 1000), 'A');
        await saveHistoryEntry(entry('mine2', 2000), 'A');
    });

    test.each([
        ['saving', () => saveHistoryEntry(entry('mine3', 4000), 'A'), ['mine3', 'theirs', 'mine2', 'mine1']],
        ['starring', () => setFavourite('combat', 'mine1', true, 'A'), ['theirs', 'mine2', 'mine1']],
        ['renaming', () => renameEntry('combat', 'mine1', 'Best', 'A'), ['theirs', 'mine2', 'mine1']],
        ['deleting', () => deleteEntry('combat', 'mine1', 'A'), ['theirs', 'mine2']],
    ])('%s one of this page’s keeps them, and shows them', async (_name, act, expected) => {
        listElsewhere('theirs', 3000, { favourite: true, favouriteAt: 3000, name: 'Record run', nameAt: 3000 });
        await act();
        expect(storedIds()).toEqual(expected);
        const shown = cachedHistoryIndex('combat', 'A');
        expect(shown.map((summary) => summary.id)).toEqual(expected);
        expect(shown.find((summary) => summary.id === 'theirs')).toMatchObject({ favourite: true, name: 'Record run' });

        // Nor is the body swept as an orphan by the saves after the next page load
        _resetMeterHistory();
        await loadHistoryIndex('combat', 'A');
        await saveHistoryEntry(entry('later', 5000), 'A');
        expect(opts.stored.has(historyEntryKey('A', 'combat', 'theirs'))).toBe(true);
    });

    test('a session the cap lets go of is not folded back without its body', async () => {
        for (let i = 3; i <= MAX_RECENT; i++) await saveHistoryEntry(entry(`mine${i}`, i * 1000), 'A');
        await setFavourite('combat', 'mine1', true, 'A');
        await saveHistoryEntry(entry('mine11', 11_000), 'A');
        // Unstarred, it is over the cap until the next save, here of a session already listed
        await setFavourite('combat', 'mine1', false, 'A');
        await saveHistoryEntry(entry('mine11', 11_500), 'A');
        expect(opts.stored.has(historyEntryKey('A', 'combat', 'mine1'))).toBe(false);
        expect(storedIds()).not.toContain('mine1');
    });

    test('deleting a session that ended ahead of this device’s clock delists it', async () => {
        await saveHistoryEntry(entry('ahead', Date.now() + 60_000), 'A');
        await deleteEntry('combat', 'ahead', 'A');
        expect(storedIds()).toEqual(['mine2', 'mine1']);
        expect(cachedHistoryIndex('combat', 'A').map((summary) => summary.id)).toEqual(['mine2', 'mine1']);
    });

    test('a game-totals reading another tab saved keeps its body as well as its summary', async () => {
        listElsewhere('x', 3000, { basis: 'game' });
        opts.stored.set(historyEntryKey('A', 'combat', 'x'), entry('x', 3000, { basis: 'game', savedAt: 3000 }));
        await saveHistoryEntry(entry('x', 3000), 'A');
        expect(opts.stored.get(KEY).find((summary) => summary.id === 'x').basis).toBe('game');
        expect(opts.stored.get(historyEntryKey('A', 'combat', 'x')).basis).toBe('game');
    });

    test('a deletion marker past its age still leaves the index when it is written', async () => {
        opts.stored.set(KEY, [
            ...opts.stored.get(KEY).filter((element) => element.id),
            { deleted: { gone: Date.now() - DELETION_TTL_MS - 1000 } },
        ]);
        _resetMeterHistory();
        await renameEntry('combat', 'mine1', 'x', 'A');
        expect(opts.stored.get(KEY).some((element) => element.deleted)).toBe(false);
    });
});

describe('a deletion is remembered with the index', () => {
    test('deleteEntry marks the id, and the list never shows the marker', async () => {
        await saveHistoryEntry(entry('combat_1', 1_000), 'A');
        await saveHistoryEntry(entry('combat_2', 2_000), 'A');
        await deleteEntry('combat', 'combat_1', 'A');

        const stored = opts.stored.get(historyIndexKey('A', 'combat'));
        expect(stored.at(-1).deleted.combat_1).toBeGreaterThan(0);
        expect((await loadHistoryIndex('combat', 'A')).map((summary) => summary.id)).toEqual(['combat_2']);

        // Read back from storage, the marker survives the next write
        _resetMeterHistory();
        await saveHistoryEntry(entry('combat_3', 3_000), 'A');
        expect(opts.stored.get(historyIndexKey('A', 'combat')).at(-1).deleted.combat_1).toBeGreaterThan(0);
    });
});
