import { describe, expect, test } from 'vitest';
import { buildGrid, columnLabels, entryFigures, gridZones, missingPieces } from './loadout-grid.js';

const HOUR_NS = 3600 * 1e9;
const entry = (zoneHrid, tier, xp, net, extra = {}) => ({
    zoneHrid,
    tier,
    simResult: {
        simulatedTime: 2 * HOUR_NS,
        experienceGained: { player1: { attack: xp, stamina: xp } },
        deaths: {},
        ...extra,
    },
    revenue: net === null ? null : { netPerHour: net },
});
const column = (entries, extra = {}) => ({ status: 'done', entries, failed: [], ...extra });
const run = (columns, tiers = [0, 1]) => ({
    columns,
    zones: [{ zoneHrid: 'z', name: 'Z', tiers }],
    playerHrid: 'player1',
    hours: 2,
});

describe('loadout grid', () => {
    test('repeated names are numbered, others left alone', () => {
        expect(columnLabels(['Stab', 'Mage', 'Stab', 'Stab'])).toEqual(['Stab (1)', 'Mage', 'Stab (2)', 'Stab (3)']);
    });

    test('zones are listed once, in order, with their tiers', () => {
        const zones = gridZones([
            { zoneHrid: 'b', difficultyTier: 0, name: 'B' },
            { zoneHrid: 'a', difficultyTier: 0, name: 'A' },
            { zoneHrid: 'b', difficultyTier: 1, name: 'B' },
        ]);
        expect(zones).toEqual([
            { zoneHrid: 'b', name: 'B', tiers: [0, 1] },
            { zoneHrid: 'a', name: 'A', tiers: [0] },
        ]);
    });

    test('the best tier follows the measure, and a tie takes the lower tier', () => {
        const columns = [column([entry('z', 0, 100, 50), entry('z', 1, 200, 50)])];
        expect(buildGrid(run(columns), 'xp')[0].cells[0]).toMatchObject({ tier: 1, value: 200 });
        expect(buildGrid(run(columns), 'profit')[0].cells[0]).toMatchObject({ tier: 0, value: 1200 });
    });

    test('a lone figure is not called best, and zero XP everywhere has no best', () => {
        const lone = buildGrid(run([column([entry('z', 0, 10, 1)]), { status: 'not-run' }]), 'xp')[0].cells;
        expect(lone.map((c) => Boolean(c.best))).toEqual([false, false]);
        const zeros = buildGrid(run([column([entry('z', 0, 0, 0)]), column([entry('z', 0, 0, 0)])]), 'xp')[0].cells;
        expect(zeros.map((c) => c.best)).toEqual([false, false]);
    });

    test('a run without revenue has no profit figure and takes no part in the ranking', () => {
        const columns = [
            column([entry('z', 0, 1, null)]),
            column([entry('z', 0, 1, -5)]),
            column([entry('z', 0, 1, -9)]),
        ];
        const cells = buildGrid(run(columns), 'profit')[0].cells;
        expect(cells[0].kind).toBe('no-price');
        expect(cells.map((c) => Boolean(c.best))).toEqual([false, true, false]);
    });

    test('tiers without a result are counted as skipped unless they failed', () => {
        const columns = [column([entry('z', 0, 1, 1)], { failed: [{ zoneHrid: 'z', tier: 1 }] })];
        expect(buildGrid(run(columns, [0, 1, 2]), 'xp')[0].cells[0]).toMatchObject({ failed: 1, skipped: 1 });
    });

    test('profit is bounded by the market cap, as the All Zones table bounds it', () => {
        const figures = entryFigures(
            {
                simResult: { simulatedTime: HOUR_NS },
                revenue: { netPerHour: 100, dropEntries: [{ itemHrid: '/items/x', countPerHour: 3 }] },
            },
            {
                playerHrid: 'player1',
                hours: 1,
                cap: ({ goldPerHour, sells }) => ({
                    capped: sells.length === 1,
                    goldPerHour: goldPerHour / 2,
                    limit: 'vol',
                }),
            }
        );
        expect(figures).toMatchObject({ profitPerDay: 1200, liquidityLimit: 'vol' });
    });

    test('gear is missing only when no copy is owned, and nothing is claimed with no inventory', () => {
        const pieces = [{ itemHrid: 'a' }, { itemHrid: 'b' }, { itemHrid: 'b' }, { itemHrid: 'old' }];
        const owned = new Map([
            ['a', 0],
            ['new', 3],
        ]);
        expect(missingPieces(pieces, owned, (h) => (h === 'old' ? 'new' : h))).toEqual(['b']);
        expect(missingPieces(pieces, new Map())).toEqual([]);
    });
});
