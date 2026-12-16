/**
 * The pivot's arithmetic.
 *
 * Everything worth getting wrong here is division: a rate over a window that
 * turns out to be zero, a total that double-counts Total Level, two tiers of a
 * dungeon folded into one row. None of it needs a page, so none of these tests
 * build one.
 */

import { describe, test, expect } from 'vitest';
import {
    getEntryDurationMs,
    lootEntryIdentity,
    isMoreCompleteEntry,
    mergeCurrentAndHistoricalEntries,
    buildActionGroupKey,
    isLabyrinthEntry,
    aggregatePivotRows,
    computeRowRates,
    EXCLUDED_XP_SKILL_HRID,
} from './loot-log-analytics.js';

const HOUR = 3_600_000;

/**
 * A loot log entry, as the game sends them.
 * @param {Object} fields - What this entry differs by
 * @returns {Object}
 */
function entry(fields = {}) {
    return {
        characterActionId: 1,
        actionHrid: '/actions/milking/cow',
        startTime: '2026-09-01T00:00:00Z',
        endTime: '2026-09-01T01:00:00Z',
        totalActiveMillis: HOUR,
        actionCount: 100,
        drops: {},
        xpGains: {},
        ...fields,
    };
}

describe('getEntryDurationMs', () => {
    test('prefers the active time the game reports over the wall clock', () => {
        // Queued overnight, actually running for ten minutes — the wall clock
        // would report the run as twelve hours of near-zero income
        const ms = getEntryDurationMs(
            entry({ startTime: '2026-09-01T00:00:00Z', endTime: '2026-09-01T12:00:00Z', totalActiveMillis: 600_000 })
        );
        expect(ms).toBe(600_000);
    });

    test('falls back to the wall clock for entries recorded before the field existed', () => {
        const ms = getEntryDurationMs(
            entry({ totalActiveMillis: undefined, startTime: '2026-09-01T00:00:00Z', endTime: '2026-09-01T02:00:00Z' })
        );
        expect(ms).toBe(2 * HOUR);
    });

    test('reports nothing rather than a negative or a NaN when the times are unusable', () => {
        expect(getEntryDurationMs(entry({ totalActiveMillis: 0, startTime: null, endTime: null }))).toBe(0);
        expect(
            getEntryDurationMs(
                entry({ totalActiveMillis: 0, startTime: '2026-09-01T02:00:00Z', endTime: '2026-09-01T00:00:00Z' })
            )
        ).toBe(0);
        expect(getEntryDurationMs(undefined)).toBe(0);
    });
});

describe('lootEntryIdentity', () => {
    test('a reissued characterActionId does not change the identity', () => {
        expect(lootEntryIdentity(entry({ characterActionId: 123 }))).toBe(
            lootEntryIdentity(entry({ characterActionId: 148 }))
        );
    });

    test('the start, the tier, the items and the party each tell runs apart', () => {
        const base = lootEntryIdentity(entry());
        expect(lootEntryIdentity(entry({ startTime: '2026-09-02T00:00:00Z' }))).not.toBe(base);
        expect(lootEntryIdentity(entry({ difficultyTier: 1 }))).not.toBe(base);
        expect(lootEntryIdentity(entry({ primaryItemHash: 'a' }))).not.toBe(base);
        expect(lootEntryIdentity(entry({ secondaryItemHash: 'a' }))).not.toBe(base);
        expect(lootEntryIdentity(entry({ partyId: 9 }))).not.toBe(base);
        expect(lootEntryIdentity(entry({ actionHrid: '/actions/milking/goat' }))).not.toBe(base);
    });

    test('an entry without an action or a start falls back to its id, and one with neither has none', () => {
        expect(lootEntryIdentity({ characterActionId: 5 })).toBe('id:5');
        expect(lootEntryIdentity({ actionCount: 1 })).toBeUndefined();
        expect(lootEntryIdentity(null)).toBeUndefined();
    });
});

describe('isMoreCompleteEntry', () => {
    test('anything beats nothing', () => {
        expect(isMoreCompleteEntry(entry(), undefined)).toBe(true);
    });

    test('the higher action count wins whatever the end times say', () => {
        const ahead = entry({ actionCount: 150, endTime: '2026-09-01T01:00:00Z' });
        const behind = entry({ actionCount: 100, endTime: '2026-09-01T05:00:00Z' });
        expect(isMoreCompleteEntry(ahead, behind)).toBe(true);
        expect(isMoreCompleteEntry(behind, ahead)).toBe(false);
    });

    test('a tie on count goes to the later end, and an exact tie replaces nothing', () => {
        const later = entry({ endTime: '2026-09-01T02:00:00Z' });
        expect(isMoreCompleteEntry(later, entry())).toBe(true);
        expect(isMoreCompleteEntry(entry(), later)).toBe(false);
        expect(isMoreCompleteEntry(entry(), entry())).toBe(false);
    });
});

describe('mergeCurrentAndHistoricalEntries', () => {
    test('the live copy of a still-running action wins over the stored one', () => {
        const stored = entry({ characterActionId: 7, actionCount: 10 });
        const live = entry({ characterActionId: 7, actionCount: 40 });

        const merged = mergeCurrentAndHistoricalEntries([live], [stored]);
        expect(merged).toHaveLength(1);
        expect(merged[0].actionCount).toBe(40);
    });

    test('entries only one side has are kept, and entries with no identity are dropped', () => {
        const merged = mergeCurrentAndHistoricalEntries(
            [entry({ characterActionId: 1 }), { characterActionId: null, actionCount: 5, drops: {}, xpGains: {} }],
            [entry({ characterActionId: 2, startTime: '2026-09-02T00:00:00Z' })]
        );
        expect(merged.map((e) => e.characterActionId).sort()).toEqual([1, 2]);
    });

    test('a run whose characterActionId was reissued mid-session is one row, the copy further along', () => {
        // Upstream's observation: a labyrinth run spanning an interrupt/resume came back
        // under a new characterActionId with the same startTime
        const stored = entry({ characterActionId: 123, actionHrid: '/actions/labyrinth/explore', actionCount: 123 });
        const live = entry({ characterActionId: 148, actionHrid: '/actions/labyrinth/explore', actionCount: 148 });

        expect(mergeCurrentAndHistoricalEntries([live], [stored])).toEqual([live]);
        // Further along wins whichever side it is on
        expect(mergeCurrentAndHistoricalEntries([stored], [live])).toEqual([live]);
    });

    test('either side may be missing entirely', () => {
        expect(mergeCurrentAndHistoricalEntries(undefined, undefined)).toEqual([]);
        expect(mergeCurrentAndHistoricalEntries([entry()], undefined)).toHaveLength(1);
    });
});

describe('buildActionGroupKey', () => {
    test('a tier is part of the identity, and no tier is its own key', () => {
        expect(buildActionGroupKey({ actionHrid: '/a/b', difficultyTier: 2 })).toBe('/a/b::2');
        expect(buildActionGroupKey({ actionHrid: '/a/b' })).toBe('/a/b::');
    });
});

describe('aggregatePivotRows', () => {
    test('sums time, actions, drops and XP per action', () => {
        const rows = aggregatePivotRows([
            entry({
                characterActionId: 1,
                actionCount: 100,
                drops: { '/items/milk': 90, '/items/coin': 5 },
                xpGains: { '/skills/milking': 1000 },
            }),
            entry({
                characterActionId: 2,
                actionCount: 50,
                drops: { '/items/milk': 40 },
                xpGains: { '/skills/milking': 500 },
            }),
        ]);

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            actionHrid: '/actions/milking/cow',
            entryCount: 2,
            actionCount: 150,
            totalTimeMs: 2 * HOUR,
            drops: { '/items/milk': 130, '/items/coin': 5 },
            xpGains: { '/skills/milking': 1500 },
        });
    });

    test('the same action at two difficulty tiers stays two rows', () => {
        const rows = aggregatePivotRows([
            entry({ characterActionId: 1, actionHrid: '/actions/combat/dungeon', difficultyTier: 1 }),
            entry({ characterActionId: 2, actionHrid: '/actions/combat/dungeon', difficultyTier: 3 }),
            entry({ characterActionId: 3, actionHrid: '/actions/combat/dungeon', difficultyTier: 3 }),
        ]);

        expect(rows).toHaveLength(2);
        expect(rows.map((row) => [row.difficultyTier, row.entryCount])).toEqual([
            [1, 1],
            [3, 2],
        ]);
    });

    test('Total Level is left out, because it is the sum of the rest', () => {
        const rows = aggregatePivotRows([
            entry({ xpGains: { '/skills/milking': 900, [EXCLUDED_XP_SKILL_HRID]: 900 } }),
        ]);
        expect(rows[0].xpGains).toEqual({ '/skills/milking': 900 });
    });

    test('enhancing is excluded, as it is everywhere else in the loot log', () => {
        const rows = aggregatePivotRows([
            entry({ characterActionId: 1, actionHrid: '/actions/enhancing/enhance' }),
            entry({ characterActionId: 2 }),
        ]);
        expect(rows).toHaveLength(1);
        expect(rows[0].actionHrid).toBe('/actions/milking/cow');
    });

    test('entries with no action, and no entries at all, produce no rows', () => {
        expect(aggregatePivotRows([])).toEqual([]);
        expect(aggregatePivotRows(undefined)).toEqual([]);
        expect(aggregatePivotRows([{}, { actionHrid: null }])).toEqual([]);
    });

    test('the date range spans every entry in the row, ignoring unparseable stamps', () => {
        const rows = aggregatePivotRows([
            entry({ characterActionId: 1, startTime: '2026-09-01T00:00:00Z', endTime: '2026-09-01T01:00:00Z' }),
            entry({ characterActionId: 2, startTime: '2026-08-01T00:00:00Z', endTime: '2026-08-01T01:00:00Z' }),
            entry({ characterActionId: 3, startTime: 'not a date', endTime: 'not a date' }),
        ]);

        expect(new Date(rows[0].earliestStartMs).toISOString()).toBe('2026-08-01T00:00:00.000Z');
        expect(new Date(rows[0].latestEndMs).toISOString()).toBe('2026-09-01T01:00:00.000Z');
    });
});

describe('computeRowRates', () => {
    test('per-skill XP/hr over the row’s whole aggregated time', () => {
        const [row] = aggregatePivotRows([
            entry({ totalActiveMillis: 2 * HOUR, xpGains: { '/skills/milking': 3000 } }),
        ]);
        const rates = computeRowRates(row, 8000, 4000);

        expect(rates.hours).toBe(2);
        expect(rates.xpEntries).toEqual([{ skillHrid: '/skills/milking', amount: 3000, perHour: 1500 }]);
        expect(rates.goldPerHourAsk).toBe(4000);
        expect(rates.goldPerHourBid).toBe(2000);
    });

    test('an entry with no duration stays out of the per-hour numerators but in the totals', () => {
        const timed = entry({
            characterActionId: 1,
            drops: { '/items/milk': 10 },
            xpGains: { '/skills/milking': 1000 },
        });
        const untimed = entry({
            characterActionId: 2,
            startTime: '2026-09-02T00:00:00Z',
            endTime: undefined,
            totalActiveMillis: 0,
            drops: { '/items/milk': 30 },
            xpGains: { '/skills/milking': 500 },
        });
        const [row] = aggregatePivotRows([timed, untimed]);
        expect(row.drops).toEqual({ '/items/milk': 40 });
        expect(row.timedDrops).toEqual({ '/items/milk': 10 });

        const rates = computeRowRates(row, 400, 200, () => 0, { askTotal: 100, bidTotal: 50 });
        expect(rates.hours).toBe(1);
        expect(rates.totalXp).toBe(1500);
        expect(rates.xpEntries[0]).toMatchObject({ amount: 1500, perHour: 1000 });
        expect(rates.totalXpPerHour).toBe(1000);
        expect(rates.goldPerHourAsk).toBe(100);
        expect(rates.goldPerHourBid).toBe(50);
    });

    test('an action training several skills gets a summed total as well', () => {
        const [row] = aggregatePivotRows([
            entry({
                actionHrid: '/actions/combat/zone',
                totalActiveMillis: 2 * HOUR,
                xpGains: { '/skills/attack': 1000, '/skills/defense': 3000 },
            }),
        ]);
        const rates = computeRowRates(row, 0, 0);

        expect(rates.totalXp).toBe(4000);
        expect(rates.totalXpPerHour).toBe(2000);
    });

    test('the skill lines follow the game’s own display order', () => {
        const [row] = aggregatePivotRows([
            entry({ xpGains: { '/skills/defense': 1, '/skills/attack': 1, '/skills/stamina': 1 } }),
        ]);
        const order = { '/skills/stamina': 1, '/skills/attack': 2, '/skills/defense': 3 };
        const rates = computeRowRates(row, 0, 0, (hrid) => order[hrid]);

        expect(rates.xpEntries.map((xp) => xp.skillHrid)).toEqual([
            '/skills/stamina',
            '/skills/attack',
            '/skills/defense',
        ]);
    });

    test('a row with no elapsed time reports zeroes rather than Infinity', () => {
        const [row] = aggregatePivotRows([
            entry({
                totalActiveMillis: 0,
                startTime: null,
                endTime: null,
                drops: { '/items/milk': 5 },
                xpGains: { '/skills/milking': 900 },
            }),
        ]);
        const rates = computeRowRates(row, 5000, 4000);

        expect(row.totalTimeMs).toBe(0);
        expect(rates.goldPerHourAsk).toBe(0);
        expect(rates.goldPerHourBid).toBe(0);
        expect(rates.totalXpPerHour).toBe(0);
        expect(rates.xpEntries[0].perHour).toBe(0);
        // The totals themselves survive — only the rates are unanswerable
        expect(rates.totalXp).toBe(900);
    });

    test('an empty history aggregates and rates to nothing', () => {
        const rows = aggregatePivotRows(mergeCurrentAndHistoricalEntries([], []));
        expect(rows).toEqual([]);

        const rates = computeRowRates(undefined, 0, 0);
        expect(rates).toMatchObject({ hours: 0, goldPerHourAsk: 0, xpEntries: [], totalXp: 0, totalXpPerHour: 0 });
    });
});

describe('aggregatePivotRows with splitLabyrinthRuns', () => {
    const lab = (startTime, actionCount, fields = {}) => ({
        actionHrid: '/actions/labyrinth/explore',
        actionCount,
        startTime,
        endTime: startTime,
        totalActiveMillis: 1000,
        drops: { '/items/labyrinth_token::0': actionCount },
        xpGains: { '/skills/attack': actionCount },
        ...fields,
    });
    const dungeon = (tier, startTime) => ({
        actionHrid: '/actions/combat/dungeon_a',
        difficultyTier: tier,
        actionCount: 1,
        startTime,
        endTime: startTime,
        totalActiveMillis: 1000,
        drops: { '/items/chest::0': 1 },
        xpGains: {},
    });
    const entries = [
        lab('2026-08-01T00:00:00Z', 10),
        lab('2026-08-02T00:00:00Z', 20),
        lab('2026-08-03T00:00:00Z', 30),
        // No start time: nothing to tell it apart by, so it stays in a run-less row
        lab(undefined, 5, { endTime: undefined }),
        dungeon(1, '2026-08-01T00:00:00Z'),
        dungeon(1, '2026-08-02T00:00:00Z'),
        dungeon(3, '2026-08-01T00:00:00Z'),
        { actionHrid: '/actions/enhancing/enhance', actionCount: 99, startTime: '2026-08-01T00:00:00Z', drops: {} },
    ];
    const labRows = (rows) => rows.filter((row) => row.actionHrid === '/actions/labyrinth/explore');

    test('off (and by default) every Labyrinth run sums into one row', () => {
        for (const rows of [aggregatePivotRows(entries), aggregatePivotRows(entries, { splitLabyrinthRuns: false })]) {
            expect(labRows(rows)).toHaveLength(1);
            expect(labRows(rows)[0].entryCount).toBe(4);
            expect(labRows(rows)[0].actionCount).toBe(65);
            expect(labRows(rows)[0].runStartTime).toBeNull();
            expect(rows).toHaveLength(3);
        }
    });

    test('on, each Labyrinth run is its own row while dungeons still group by tier', () => {
        const rows = aggregatePivotRows(entries, { splitLabyrinthRuns: true });
        const labs = labRows(rows);

        expect(labs).toHaveLength(4);
        expect(labs.map((row) => row.runStartTime)).toEqual([
            '2026-08-01T00:00:00Z',
            '2026-08-02T00:00:00Z',
            '2026-08-03T00:00:00Z',
            null,
        ]);
        expect(labs.map((row) => row.actionCount)).toEqual([10, 20, 30, 5]);
        const dungeons = rows.filter((row) => row.actionHrid === '/actions/combat/dungeon_a');
        expect(dungeons.map((row) => [row.difficultyTier, row.entryCount])).toEqual([
            [1, 2],
            [3, 1],
        ]);
        expect(dungeons.every((row) => row.runStartTime === null)).toBe(true);
        expect(rows.some((row) => row.actionHrid === '/actions/enhancing/enhance')).toBe(false);
    });

    test('on with no Labyrinth runs is the same grouping as off', () => {
        const others = entries.filter((entry) => !isLabyrinthEntry(entry));
        expect(aggregatePivotRows(others, { splitLabyrinthRuns: true })).toEqual(aggregatePivotRows(others));
    });

    test('totals are the same in both modes', () => {
        const total = (rows) =>
            rows.reduce(
                (sum, row) => ({
                    actions: sum.actions + row.actionCount,
                    tokens: sum.tokens + (row.drops['/items/labyrinth_token::0'] || 0),
                    xp: sum.xp + (row.xpGains['/skills/attack'] || 0),
                }),
                { actions: 0, tokens: 0, xp: 0 }
            );
        expect(total(aggregatePivotRows(entries, { splitLabyrinthRuns: true }))).toEqual(
            total(aggregatePivotRows(entries))
        );
    });

    test('the group key splits only Labyrinth entries, and only when asked', () => {
        const run = lab('2026-08-01T00:00:00Z', 1);
        expect(buildActionGroupKey(run)).toBe('/actions/labyrinth/explore::');
        expect(buildActionGroupKey(run, { splitLabyrinthRuns: true })).toBe(
            '/actions/labyrinth/explore::::2026-08-01T00:00:00Z'
        );
        const zone = dungeon(1, '2026-08-01T00:00:00Z');
        expect(buildActionGroupKey(zone, { splitLabyrinthRuns: true })).toBe(buildActionGroupKey(zone));
        expect(isLabyrinthEntry({ actionHrid: '/actions/labyrinth_like/x' })).toBe(false);
        expect(isLabyrinthEntry(null)).toBe(false);
    });
});
