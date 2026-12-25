/**
 * The dungeon ROI board's arithmetic: rows from runs, sessions, a sim snapshot
 * and injected prices, with every figure labelled measured or sim.
 */

import { describe, test, expect } from 'vitest';
import {
    buildDungeonRoiRows,
    sortRoiRows,
    median,
    confidenceTag,
    priceKeys,
    priceRewards,
    measuredSessionRates,
    simReading,
    groupRunsByDungeonTier,
    runPartySize,
    whatIfFigures,
} from './dungeon-roi-board.js';

const DEN = '/actions/combat/chimerical_den';
const COVE = '/actions/combat/pirate_cove';

const dungeons = [
    { hrid: DEN, name: 'Chimerical Den', maxWaves: 50, maxDifficulty: 2 },
    { hrid: COVE, name: 'Pirate Cove', maxWaves: 65, maxDifficulty: 2 },
];

/** A reward table reader standing in for the sim adapter's expected drops. */
function rewardsPerRun(dungeonHrid, tier, partySize, dropQuantity) {
    const prefix = dungeonHrid === DEN ? 'chimerical' : 'pirate';
    const chests = (5 / partySize) * (1 + dropQuantity);
    return new Map([
        [`/items/${prefix}_chest`, chests],
        [`/items/${prefix}_refinement_chest`, 0.02 + 0.01 * tier],
        [`/items/${prefix}_token`, 40],
    ]);
}

const pricing = {
    rewardsPerRun,
    isToken: (hrid) => hrid.endsWith('_token'),
    tokenValue: () => 100,
    valueOf: (hrid) => (hrid.includes('refinement') ? 50_000 : hrid.endsWith('_chest') ? 20_000 : null),
    keyCost: (hrid) => (hrid.endsWith('_entry_key') ? 3_000 : 1_000),
    entryKeyFor: (hrid) => (hrid === DEN ? '/items/chimerical_entry_key' : '/items/pirate_entry_key'),
    consumablePrice: () => 200,
};

function run(dungeonName, tier, durationMs, team = ['Me']) {
    return { dungeonName, tier, duration: durationMs, team, teamKey: team.join(',') };
}

describe('median and confidence', () => {
    test('median ignores non-numbers and averages an even middle', () => {
        expect(median([3, 1, 2])).toBe(2);
        expect(median([4, 1, 3, 2])).toBe(2.5);
        expect(median([null, 'x', 7])).toBe(7);
        expect(median([])).toBeNull();
    });

    test('runs of unknown tier are never more than low', () => {
        expect(confidenceTag(315, false, { tierKnown: false }).label).toBe('low');
        expect(confidenceTag(0, true, { tierKnown: false }).label).toBe('sim');
    });

    test('confidence steps with run count and falls back to sim or none', () => {
        expect(confidenceTag(25, false).label).toBe('high');
        expect(confidenceTag(5, false).label).toBe('medium');
        expect(confidenceTag(1, true).label).toBe('low');
        expect(confidenceTag(0, true).label).toBe('sim');
        expect(confidenceTag(0, false).label).toBe('none');
    });
});

describe('grouping runs', () => {
    test('by dungeon name then tier, with tierless runs under null', () => {
        const grouped = groupRunsByDungeonTier([
            run('Chimerical Den', 1, 1000),
            run('Chimerical Den', null, 1000),
            run('Chimerical Den', '2', 1000),
            { dungeonName: 'Unknown', duration: 1000 },
        ]);
        expect([...grouped.get('Chimerical Den').keys()]).toEqual([1, null, 2]);
        expect(grouped.has('Unknown')).toBe(false);
    });

    test('party size comes from the team, then the key, then solo', () => {
        expect(runPartySize({ team: ['a', 'b', 'c'] })).toBe(3);
        expect(runPartySize({ teamKey: 'a,b' })).toBe(2);
        expect(runPartySize({})).toBe(1);
    });
});

describe('pricing a completion', () => {
    test('tokens, chests and refinement chests are told apart and summed', () => {
        const rewards = priceRewards(rewardsPerRun(DEN, 0, 1, 0), pricing);
        expect(rewards.tokensPerRun).toBe(40);
        expect(rewards.tokenValuePerRun).toBe(4_000);
        expect(rewards.chestsPerRun).toBe(5);
        expect(rewards.refinementChestsPerRun).toBeCloseTo(0.02);
        expect(rewards.chestEvPerRun).toBeCloseTo(5 * 20_000 + 0.02 * 50_000);
        expect(rewards.tokenHrid).toBe('/items/chimerical_token');
    });

    test('a chest minimum and a guessed token are carried up to the row, and a flagged zero stays a value', () => {
        const flagged = {
            ...pricing,
            valueOf: (hrid) => (hrid.includes('refinement') ? 50_000 : hrid.endsWith('_chest') ? 0 : null),
            isMinimum: (hrid) => hrid.endsWith('_chest'),
            isGuess: (hrid) => hrid.endsWith('_token'),
        };
        const rewards = priceRewards(rewardsPerRun(DEN, 0, 1, 0), flagged);
        expect(rewards.chestMinimum).toBe(true);
        expect(rewards.tokenGuess).toBe(true);
        expect(rewards.otherMinimum).toBe(false);
        // The all-estimated chest contributes a flagged 0, and its figure is the refinement chest's alone
        expect(rewards.chestEvPerRun).toBeCloseTo(0.02 * 50_000);
        expect(rewards.items.find((item) => item.kind === 'chest' && item.minimum)).toMatchObject({ value: 0 });
        expect(priceRewards(rewardsPerRun(DEN, 0, 1, 0), pricing)).toMatchObject({
            chestMinimum: false,
            tokenGuess: false,
        });
    });

    test('keys: one entry key per reward chest, one chest key per chest of either kind', () => {
        // Solo: the completion pays five shares of the chest and costs five
        // keys, not one. Refinement chests take a chest key and no entry key.
        const rewards = priceRewards(rewardsPerRun(DEN, 0, 1, 0), pricing);
        const keys = priceKeys(DEN, rewards, pricing);
        expect(keys.entries).toEqual([
            { itemHrid: '/items/chimerical_entry_key', count: 5, unitCost: 3_000, estimated: false },
            { itemHrid: '/items/chimerical_chest_key', count: 5.02, unitCost: 1_000, estimated: false },
        ]);
        expect(keys.total).toBeCloseTo(5 * 3_000 + 5.02 * 1_000);
        expect(keys.complete).toBe(true);
    });

    test('a full party is charged one entry key, and a quantity bonus buys extra chests at extra keys', () => {
        const full = priceKeys(DEN, priceRewards(rewardsPerRun(DEN, 0, 5, 0), pricing), pricing);
        expect(full.entries[0]).toEqual({
            itemHrid: '/items/chimerical_entry_key',
            count: 1,
            unitCost: 3_000,
            estimated: false,
        });

        const bonus = priceKeys(DEN, priceRewards(rewardsPerRun(DEN, 0, 5, 0.295), pricing), pricing);
        expect(bonus.entries[0].count).toBeCloseTo(1.295);
    });

    test('a completion with no regular chest spends no entry key', () => {
        const rewards = priceRewards(new Map([['/items/chimerical_token', 40]]), pricing);
        const keys = priceKeys(DEN, rewards, pricing);
        expect(keys.entries).toEqual([]);
        expect(keys.total).toBe(0);
    });

    test('refinement chests pull a chest key but never an entry key', () => {
        const rewards = priceRewards(
            new Map([
                ['/items/chimerical_chest', 1],
                ['/items/chimerical_refinement_chest', 2],
            ]),
            pricing
        );
        const keys = priceKeys(DEN, rewards, pricing);
        expect(keys.entries).toEqual([
            { itemHrid: '/items/chimerical_entry_key', count: 1, unitCost: 3_000, estimated: false },
            { itemHrid: '/items/chimerical_chest_key', count: 3, unitCost: 1_000, estimated: false },
        ]);
    });

    test('a refinement-only payout charges its chest key without an entry key', () => {
        const rewards = priceRewards(new Map([['/items/chimerical_refinement_chest', 2]]), pricing);
        const keys = priceKeys(DEN, rewards, pricing);
        expect(keys.entries).toEqual([
            { itemHrid: '/items/chimerical_chest_key', count: 2, unitCost: 1_000, estimated: false },
        ]);
        expect(keys.total).toBe(2_000);
    });

    test('a key costed from estimated materials is flagged on its entry and on the total', () => {
        const rewards = priceRewards(rewardsPerRun(DEN, 0, 1, 0), pricing);
        const keys = priceKeys(DEN, rewards, { ...pricing, keyEstimated: (hrid) => hrid.endsWith('_chest_key') });

        expect(keys.estimated).toBe(true);
        expect(keys.entries.map((entry) => entry.estimated)).toEqual([false, true]);
        expect(priceKeys(DEN, rewards, pricing).estimated).toBe(false);
    });

    test('an unpriced key is not an estimated one', () => {
        const rewards = priceRewards(rewardsPerRun(DEN, 0, 1, 0), pricing);
        const keys = priceKeys(DEN, rewards, { ...pricing, keyCost: () => null, keyEstimated: () => true });

        expect(keys.estimated).toBe(false);
    });

    test('an unpriceable key leaves the total null rather than free', () => {
        const rewards = priceRewards(rewardsPerRun(DEN, 0, 1, 0), pricing);
        const keys = priceKeys(DEN, rewards, { ...pricing, keyCost: () => null });
        expect(keys.total).toBeNull();
        expect(keys.complete).toBe(false);
    });

    test('an unidentifiable entry key marks the cost incomplete, not free', () => {
        // A dungeon entryKeyFor cannot resolve (missing from both game data and
        // the fallback table) must not read as "needs no key" - regression for
        // entries.every() on an empty array being vacuously true.
        const rewards = priceRewards(rewardsPerRun(DEN, 0, 1, 0), pricing);
        const keys = priceKeys(DEN, rewards, { ...pricing, entryKeyFor: () => null });
        expect(keys.entries).toEqual([
            { itemHrid: '/items/chimerical_chest_key', count: 5.02, unitCost: 1_000, estimated: false },
        ]);
        expect(keys.complete).toBe(false);
    });
});

describe('measured sessions and the sim snapshot', () => {
    test("session rates are the character's own, over the dungeon's sessions only", () => {
        const sessions = [
            {
                actionHrid: DEN,
                durationSeconds: 1800,
                players: [
                    { isCurrentPlayer: false, consumables: [{ itemHrid: '/items/x', consumed: 999 }], experience: {} },
                    {
                        isCurrentPlayer: true,
                        consumables: [{ itemHrid: '/items/coffee', consumed: 10 }],
                        experience: { attack: 6000, stamina: 3000 },
                    },
                ],
            },
            { actionHrid: COVE, durationSeconds: 3600, players: [{ isCurrentPlayer: true, consumables: [] }] },
        ];
        const rates = measuredSessionRates(sessions, DEN, () => 200);
        expect(rates.sessions).toBe(1);
        expect(rates.hours).toBeCloseTo(0.5);
        expect(rates.consumableCostPerHour).toBeCloseTo(4_000);
        expect(rates.xpPerHour).toBeCloseTo(18_000);
        expect(measuredSessionRates(sessions, '/actions/combat/nowhere', () => 200)).toBeNull();
    });

    test('an unflagged party session is skipped rather than read as slot 0', () => {
        // A snapshot from before the isCurrentPlayer flag existed, on a party
        // run. Before the fix this fell back to players[0] and mixed someone
        // else's consumables and XP into the character's own rate.
        const sessions = [
            {
                actionHrid: DEN,
                durationSeconds: 1800,
                players: [
                    { consumables: [{ itemHrid: '/items/x', consumed: 999 }], experience: { attack: 999_999 } },
                    { consumables: [{ itemHrid: '/items/coffee', consumed: 10 }], experience: { attack: 6000 } },
                ],
            },
        ];
        expect(measuredSessionRates(sessions, DEN, () => 200)).toBeNull();
    });

    test('an unflagged solo session still counts', () => {
        const sessions = [
            {
                actionHrid: DEN,
                durationSeconds: 1800,
                players: [{ consumables: [{ itemHrid: '/items/coffee', consumed: 10 }], experience: { attack: 6000 } }],
            },
        ];
        const rates = measuredSessionRates(sessions, DEN, () => 200);
        expect(rates.sessions).toBe(1);
        expect(rates.xpPerHour).toBeCloseTo(12_000);
    });

    test('an unpriced consumed item leaves measured food cost unknown', () => {
        const sessions = [
            {
                actionHrid: DEN,
                durationSeconds: 1800,
                players: [
                    {
                        isCurrentPlayer: true,
                        consumables: [{ itemHrid: '/items/coffee', consumed: 10 }],
                        experience: { attack: 6000 },
                    },
                ],
            },
        ];
        const rates = measuredSessionRates(sessions, DEN, () => null);
        expect(rates.consumableCostPerHour).toBeNull();
        expect(rates.xpPerHour).toBe(12_000);
    });

    test('the snapshot gives a clear time only when its dungeon figures are there', () => {
        const snapshot = {
            zones: [
                { zoneHrid: DEN, difficultyTier: 1, xpPerHour: 50_000 },
                {
                    zoneHrid: COVE,
                    difficultyTier: 0,
                    xpPerHour: 70_000,
                    dungeon: {
                        completions: 12,
                        simHours: 6,
                        partySize: 1,
                        consumableCostPerHour: 9_000,
                        deathsPerHour: 0,
                    },
                },
            ],
        };
        expect(simReading(snapshot, DEN, 1)).toEqual({
            clearSeconds: null,
            partySize: null,
            consumableCostPerHour: null,
            xpPerHour: 50_000,
            deathsPerHour: null,
            consumableUnpriced: false,
        });
        expect(simReading(snapshot, COVE, 0).clearSeconds).toBe(1800);
        expect(simReading(snapshot, COVE, 0).consumableCostPerHour).toBe(9_000);
        expect(simReading(snapshot, DEN, 2)).toBeNull();
    });

    test('a simulated food bill that left an unpriced drink out is unknown; an unpriced key does not touch it', () => {
        const row = (unpricedCosts) => ({
            zones: [
                {
                    zoneHrid: COVE,
                    difficultyTier: 0,
                    ...(unpricedCosts ? { unpricedDrops: [], unpricedCosts } : {}),
                    dungeon: { completions: 12, simHours: 6, partySize: 1, consumableCostPerHour: 9_000 },
                },
            ],
        });
        const drink = simReading(row(['/items/pirate_entry_key', '/items/ultra_wisdom_coffee']), COVE, 0);
        expect(drink).toMatchObject({ consumableCostPerHour: null, consumableUnpriced: true, clearSeconds: 1800 });
        const keys = ['/items/pirate_entry_key', '/items/pirate_chest_key'];
        expect(simReading(row(keys), COVE, 0).consumableCostPerHour).toBe(9_000);
        // A snapshot saved before the field existed keeps the figure it has
        expect(simReading(row(null), COVE, 0).consumableCostPerHour).toBe(9_000);
    });
});

describe('buildDungeonRoiRows', () => {
    const runs = [
        run('Chimerical Den', 1, 600_000),
        run('Chimerical Den', 1, 660_000),
        run('Chimerical Den', 1, 5_000_000), // the dinner run; the median shrugs it off
        run('Chimerical Den', null, 900_000, ['Me', 'Pal']),
    ];
    const snapshot = {
        zones: [
            {
                zoneHrid: COVE,
                difficultyTier: 0,
                xpPerHour: 70_000,
                dungeon: { completions: 10, simHours: 5, partySize: 1, consumableCostPerHour: 3_600, deathsPerHour: 0 },
            },
        ],
    };

    test('one row per dungeon and tier, plus a T? row for tierless runs, sorted by gold/hr', () => {
        const rows = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing });
        expect(rows.map((row) => row.key).sort()).toEqual(
            [`${DEN}::T0`, `${DEN}::T1`, `${DEN}::T2`, `${DEN}::T?`, `${COVE}::T0`, `${COVE}::T1`, `${COVE}::T2`].sort()
        );

        // Rows with an hourly figure come first, best first; rows without one last
        const hourly = rows.filter((row) => Number.isFinite(row.netPerHour)).map((row) => row.netPerHour);
        expect(hourly).toEqual([...hourly].sort((a, b) => b - a));
        expect(rows.slice(hourly.length).every((row) => row.netPerHour === null)).toBe(true);
    });

    test('a row carries whether its key cost rests on estimated materials', () => {
        const plain = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing });
        const guessed = buildDungeonRoiRows({
            dungeons,
            runs,
            snapshot,
            pricing: { ...pricing, keyEstimated: () => true },
        });

        expect(plain.every((row) => row.keyCostEstimated === false)).toBe(true);
        expect(guessed.every((row) => row.keyCostEstimated === true)).toBe(true);
    });

    test('a measured row takes the median clear time and counts its runs', () => {
        const rows = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing });
        const den1 = rows.find((row) => row.key === `${DEN}::T1`);

        expect(den1.runs).toBe(3);
        expect(den1.clearSource).toBe('measured');
        expect(den1.clearSeconds).toBe(660);
        expect(den1.wavesPerMinute).toBeCloseTo(50 / 11);
        expect(den1.confidence.label).toBe('low');
        expect(den1.partySize).toBe(1);
        expect(den1.partySizeSource).toBe('runs');

        // Solo at no quantity bonus: 5 chests, 40 tokens, refinement at T1 = 0.03
        const revenue = 5 * 20_000 + 0.03 * 50_000 + 40 * 100;
        // Five chests cost five entry keys, and every chest a chest key
        const keys = 5 * 3_000 + 5.03 * 1_000;
        expect(den1.revenuePerRun).toBeCloseTo(revenue);
        expect(den1.keyCostPerRun).toBeCloseTo(keys);
        // No sessions and no sim for this tier: the food bill is unknown, so
        // there is no honest net to report — an unknown cost is not a zero cost
        expect(den1.consumableCostPerRun).toBeNull();
        expect(den1.costComplete).toBe(false);
        expect(den1.costGap).toBe('consumables');
        expect(den1.netPerRun).toBeNull();
        expect(den1.netPerHour).toBeNull();
        expect(den1.xpPerHour).toBeNull();
    });

    test('with no runs the sim supplies clear time, food and XP, and every one is marked sim', () => {
        const rows = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing });
        const cove0 = rows.find((row) => row.key === `${COVE}::T0`);

        expect(cove0.runs).toBe(0);
        expect(cove0.clearSource).toBe('sim');
        expect(cove0.clearSeconds).toBe(1800);
        expect(cove0.consumableSource).toBe('sim');
        expect(cove0.consumableCostPerRun).toBeCloseTo(1_800);
        expect(cove0.xpSource).toBe('sim');
        expect(cove0.xpPerHour).toBe(70_000);
        expect(cove0.confidence.label).toBe('sim');
        expect(cove0.partySizeSource).toBe('sim');
        expect(cove0.netPerHour).toBeCloseTo(cove0.netPerRun * 2);
    });

    test('a tier with neither runs nor sim reports no net at all, not a costless one', () => {
        const rows = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing });
        const cove2 = rows.find((row) => row.key === `${COVE}::T2`);
        expect(cove2.clearSource).toBeNull();
        expect(cove2.revenuePerRun).toBeGreaterThan(0);
        expect(cove2.costComplete).toBe(false);
        expect(cove2.netPerRun).toBeNull();
        expect(cove2.netPerHour).toBeNull();
        expect(cove2.confidence.label).toBe('none');
    });

    test('an unpriced key leaves the net blank rather than counting the key as free', () => {
        const rows = buildDungeonRoiRows({
            dungeons,
            runs,
            snapshot,
            pricing: { ...pricing, keyCost: (hrid) => (hrid.endsWith('_entry_key') ? null : 1_000) },
        });
        const cove0 = rows.find((row) => row.key === `${COVE}::T0`);

        // The sim gives this row a clear time and a food bill, so keys are the
        // only thing missing
        expect(cove0.consumableCostPerRun).toBeGreaterThan(0);
        expect(cove0.costGap).toBe('keys');
        expect(cove0.netPerRun).toBeNull();
        expect(cove0.netPerHour).toBeNull();
    });

    test('Clear is the median of the party the row prices, and everything built on it follows', () => {
        const four = (name) => ['Me', 'A', 'B', name];
        const mixed = [
            ...Array.from({ length: 3 }, () => run('Pirate Cove', 0, 300_000, ['Me'])),
            ...Array.from({ length: 5 }, (_, i) => run('Pirate Cove', 0, 600_000 + i, four(`C${i}`))),
        ];
        const one = (input) =>
            buildDungeonRoiRows({ dungeons, runs: mixed, snapshot, pricing, ...input }).find(
                (row) => row.key === `${COVE}::T0`
            );
        const row = one({});
        expect(row.partySize).toBe(4);
        expect(row.runs).toBe(8);
        expect(row.clearRuns).toBe(5);
        expect(row.clearSeconds).toBeCloseTo(600.002, 6);
        expect(row.runsPerHour).toBeCloseTo(3600 / 600.002, 6);
        expect(row.confidence.label).toBe('medium');
        expect(row.wavesPerMinute).toBeCloseTo(row.maxWaves / (600.002 / 60), 6);
        if (Number.isFinite(row.netPerHour)) expect(row.netPerHour).toBeCloseTo(row.netPerRun * row.runsPerHour);

        // A party filter means what it always did
        const solo = one({ filters: { partySize: 1 } });
        expect(solo.clearSeconds).toBe(300);
        expect(solo.clearRuns).toBe(3);
        expect(solo.confidence.label).toBe('low');
    });

    test('a T? row with many runs of mixed parties is low, and its Clear is the commonest party', () => {
        const mixed = [
            ...Array.from({ length: 30 }, () => run('Chimerical Den', null, 600_000, ['Me', 'A'])),
            ...Array.from({ length: 10 }, () => run('Chimerical Den', null, 1_800_000, ['Me'])),
        ];
        const row = buildDungeonRoiRows({ dungeons, runs: mixed, snapshot, pricing }).find(
            (entry) => entry.key === `${DEN}::T?`
        );
        expect(row.runs).toBe(40);
        expect(row.clearRuns).toBe(30);
        expect(row.clearSeconds).toBe(600);
        expect(row.partySize).toBe(2);
        expect(row.confidence.label).toBe('low');
    });

    test('runs of the priced party with no duration leave Clear to the sim, never another party', () => {
        const mixed = [
            ...Array.from({ length: 3 }, () => run('Pirate Cove', 0, 0, ['Me', 'A'])),
            run('Pirate Cove', 0, 300_000, ['Me']),
        ];
        const row = buildDungeonRoiRows({ dungeons, runs: mixed, snapshot, pricing }).find(
            (entry) => entry.key === `${COVE}::T0`
        );
        expect(row.clearRuns).toBe(0);
        expect(row.clearSource).toBe('sim');
        expect(row.confidence.label).toBe('sim');
    });

    test('a fully priced row still reports its net', () => {
        const rows = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing });
        const cove0 = rows.find((row) => row.key === `${COVE}::T0`);

        expect(cove0.costComplete).toBe(true);
        expect(cove0.costGap).toBeNull();
        expect(cove0.netPerRun).toBeCloseTo(cove0.revenuePerRun - cove0.keyCostPerRun - cove0.consumableCostPerRun);
        expect(cove0.netPerHour).toBeCloseTo(cove0.netPerRun * cove0.runsPerHour);
    });

    test('the T? row is measured from tierless runs and priced as T0, at their party size', () => {
        const rows = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing });
        const unknown = rows.find((row) => row.key === `${DEN}::T?`);
        expect(unknown.tier).toBeNull();
        expect(unknown.tierAssumed).toBe(true);
        expect(unknown.runs).toBe(1);
        expect(unknown.clearSeconds).toBe(900);
        expect(unknown.partySize).toBe(2);
        // Two players split the five chests
        expect(unknown.chestsPerRun).toBeCloseTo(2.5);
        expect(unknown.refinementChestsPerRun).toBeCloseTo(0.02);
    });

    test('measured sessions beat the sim for food and XP, per dungeon', () => {
        const sessions = [
            {
                actionHrid: COVE,
                durationSeconds: 3600,
                players: [
                    {
                        isCurrentPlayer: true,
                        consumables: [{ itemHrid: '/items/coffee', consumed: 5 }],
                        experience: { attack: 90_000 },
                    },
                ],
            },
        ];
        const rows = buildDungeonRoiRows({ dungeons, runs, sessions, snapshot, pricing });
        const cove0 = rows.find((row) => row.key === `${COVE}::T0`);
        expect(cove0.consumableSource).toBe('measured');
        expect(cove0.consumableCostPerHour).toBe(1_000);
        expect(cove0.xpSource).toBe('measured');
        expect(cove0.xpPerHour).toBe(90_000);
        // Clear time is still the sim's — sessions carry no completions
        expect(cove0.clearSource).toBe('sim');
    });

    test('an unpriced consumed item cannot produce a net profit without a sim food estimate', () => {
        const sessions = [
            {
                actionHrid: COVE,
                durationSeconds: 3600,
                players: [
                    {
                        isCurrentPlayer: true,
                        consumables: [{ itemHrid: '/items/coffee', consumed: 5 }],
                        experience: { attack: 90_000 },
                    },
                ],
            },
        ];
        const unknownFoodSnapshot = {
            zones: [
                {
                    zoneHrid: COVE,
                    difficultyTier: 0,
                    dungeon: { completions: 10, simHours: 5, partySize: 1, consumableCostPerHour: null },
                },
            ],
        };
        const rows = buildDungeonRoiRows({
            dungeons,
            runs: [],
            sessions,
            snapshot: unknownFoodSnapshot,
            pricing: { ...pricing, consumablePrice: () => null },
        });
        const cove0 = rows.find((row) => row.key === `${COVE}::T0`);
        expect(cove0.clearSeconds).toBe(1800);
        expect(cove0.consumableCostPerHour).toBeNull();
        expect(cove0.consumableUnpriced).toBe(true);
        expect(cove0.costGap).toBe('consumables');
        expect(cove0.netPerRun).toBeNull();
    });

    test('an unpriced consumed item uses the sim food estimate when available', () => {
        const sessions = [
            {
                actionHrid: COVE,
                durationSeconds: 3600,
                players: [
                    {
                        isCurrentPlayer: true,
                        consumables: [{ itemHrid: '/items/coffee', consumed: 5 }],
                        experience: {},
                    },
                ],
            },
        ];
        const rows = buildDungeonRoiRows({
            dungeons,
            runs: [],
            sessions,
            snapshot,
            pricing: { ...pricing, consumablePrice: () => null },
        });
        const cove0 = rows.find((row) => row.key === `${COVE}::T0`);
        expect(cove0.consumableSource).toBe('sim');
        expect(cove0.consumableCostPerHour).toBe(3_600);
        expect(cove0.costComplete).toBe(true);
    });

    test('the tier filter keeps only that tier; the party filter narrows runs and reprices the split', () => {
        const tierOnly = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing, filters: { tier: 1 } });
        expect(tierOnly.map((row) => row.tier)).toEqual([1, 1]);

        const party = buildDungeonRoiRows({ dungeons, runs, snapshot, pricing, filters: { partySize: 2 } });
        const den1 = party.find((row) => row.key === `${DEN}::T1`);
        expect(den1.runs).toBe(0); // the three T1 runs were solo
        expect(den1.partySize).toBe(2);
        expect(den1.partySizeSource).toBe('filter');
        expect(den1.chestsPerRun).toBeCloseTo(2.5);
        const unknown = party.find((row) => row.key === `${DEN}::T?`);
        expect(unknown.runs).toBe(1);
    });

    test('the drop quantity bonus raises chests and the chest keys with them', () => {
        const rows = buildDungeonRoiRows({ dungeons, runs: [], snapshot, pricing, dropQuantity: 0.2 });
        const den0 = rows.find((row) => row.key === `${DEN}::T0`);
        expect(den0.chestsPerRun).toBeCloseTo(6);
        expect(den0.keyEntries[1].count).toBeCloseTo(6.02);
    });

    test('a reward table that throws costs the row its rewards, not the board', () => {
        const rows = buildDungeonRoiRows({
            dungeons,
            runs: [],
            snapshot,
            pricing: {
                ...pricing,
                rewardsPerRun: () => {
                    throw new Error('no table');
                },
            },
        });
        expect(rows).toHaveLength(6);
        expect(rows.every((row) => row.revenuePerRun === null && row.keyCostPerRun === null)).toBe(true);
    });

    test('a missing reward table leaves key cost and net unknown, unlike a known empty table', () => {
        const denSnapshot = {
            zones: [
                {
                    zoneHrid: DEN,
                    difficultyTier: 0,
                    dungeon: { completions: 10, simHours: 1, partySize: 1, consumableCostPerHour: 3600 },
                },
            ],
        };
        const input = { dungeons: [{ ...dungeons[0], maxDifficulty: 0 }], runs: [], snapshot: denSnapshot };
        const missing = buildDungeonRoiRows({
            ...input,
            pricing: { ...pricing, rewardsPerRun: () => null },
        })[0];
        const knownEmpty = buildDungeonRoiRows({
            ...input,
            pricing: { ...pricing, rewardsPerRun: () => new Map() },
        })[0];

        expect(missing).toMatchObject({
            keyCostPerRun: null,
            revenuePerRun: null,
            netPerRun: null,
            costGap: 'rewards',
        });
        expect(knownEmpty).toMatchObject({ keyCostPerRun: 0, revenuePerRun: 0, costGap: null });
        expect(knownEmpty.netPerRun).toBeLessThan(0);
    });
});

describe('sortRoiRows', () => {
    const rows = [
        { dungeonName: 'B', tier: 0, netPerHour: 10 },
        { dungeonName: 'A', tier: 1, netPerHour: null },
        { dungeonName: 'A', tier: 0, netPerHour: 30 },
    ];

    test('numeric columns put missing values last either way', () => {
        expect(sortRoiRows(rows, 'netPerHour', false).map((row) => row.netPerHour)).toEqual([30, 10, null]);
        expect(sortRoiRows(rows, 'netPerHour', true).map((row) => row.netPerHour)).toEqual([10, 30, null]);
    });

    test('the dungeon column sorts by name then tier', () => {
        expect(sortRoiRows(rows, 'dungeon', true).map((row) => `${row.dungeonName}${row.tier}`)).toEqual([
            'A0',
            'A1',
            'B0',
        ]);
    });
});

describe('whatIfFigures', () => {
    // 100k revenue, 10k keys, 6k food an hour, a 10 minute clear
    const row = (extra = {}) => ({
        rewardsKnown: true,
        costGap: null,
        revenuePerRun: 100_000,
        keyCostPerRun: 10_000,
        consumableCostPerHour: 6_000,
        clearSeconds: 600,
        ...extra,
    });

    test('nothing typed, or a non-positive figure, is no what-if', () => {
        expect(whatIfFigures(row())).toBeNull();
        expect(whatIfFigures(row(), { minutesPerRun: null, runsPerDay: null })).toBeNull();
        expect(whatIfFigures(row(), { minutesPerRun: 0 })).toBeNull();
        expect(whatIfFigures(row(), { runsPerDay: -3 })).toBeNull();
        expect(whatIfFigures(row(), { minutesPerRun: 'x' })).toBeNull();
    });

    test('typed minutes scale the food, and a day fills with back-to-back runs', () => {
        const out = whatIfFigures(row(), { minutesPerRun: 20 });
        expect(out.consumableCostPerRun).toBe(2_000);
        expect(out.netPerRun).toBe(100_000 - 10_000 - 2_000);
        expect(out.runsPerDay).toBe(72);
        expect(out.netPerDay).toBe(88_000 * 72);
    });

    test('typed runs per day alone use the row clear time for food', () => {
        const out = whatIfFigures(row(), { runsPerDay: 30 });
        expect(out.minutesPerRun).toBe(10);
        expect(out.netPerRun).toBe(100_000 - 10_000 - 1_000);
        expect(out.netPerDay).toBe(89_000 * 30);
    });

    test('both typed: runs per day is taken as typed, not derived from the minutes', () => {
        const out = whatIfFigures(row(), { minutesPerRun: 20, runsPerDay: 10 });
        expect(out.netPerDay).toBe(88_000 * 10);
    });

    test('typed runs per day are capped at what fits in 24 h, and say so', () => {
        // 20 minute runs: 72 fit in a day
        const over = whatIfFigures(row(), { minutesPerRun: 20, runsPerDay: 100 });
        expect(over.runsPerDay).toBe(72);
        expect(over.runsCappedFrom).toBe(100);
        expect(over.netPerDay).toBe(88_000 * 72);
        // Not a whole number of runs: the cap is 1440 / 7, exactly what a blank box fills the day with
        const seven = whatIfFigures(row(), { minutesPerRun: 7, runsPerDay: 300 });
        expect(seven.runsPerDay).toBe(1440 / 7);
        expect(seven.runsPerDay).toBe(whatIfFigures(row(), { minutesPerRun: 7 }).runsPerDay);
        // Typed 206 is over 205.7, 205 is under it and untouched
        expect(whatIfFigures(row(), { minutesPerRun: 7, runsPerDay: 206 }).runsCappedFrom).toBe(206);
        expect(whatIfFigures(row(), { minutesPerRun: 7, runsPerDay: 205 }).runsPerDay).toBe(205);
        // A run longer than a day: the cap is below one run, not zero
        const long = whatIfFigures(row(), { minutesPerRun: 2000, runsPerDay: 3 });
        expect(long.runsPerDay).toBeCloseTo(0.72, 9);
        expect(long.runsCappedFrom).toBe(3);
        // The row's own 10 minute clear applies when only runs are typed: 144 fit
        const own = whatIfFigures(row(), { runsPerDay: 500 });
        expect(own.runsPerDay).toBe(144);
        expect(own.runsCappedFrom).toBe(500);
    });

    test('typed runs exactly at the cap, under it, zero and empty are not capped', () => {
        const at = whatIfFigures(row(), { minutesPerRun: 20, runsPerDay: 72 });
        expect(at.runsPerDay).toBe(72);
        expect(at.runsCappedFrom).toBeNull();
        expect(whatIfFigures(row(), { minutesPerRun: 20, runsPerDay: 10 }).runsCappedFrom).toBeNull();
        // 1.2 min is 1200 runs; float division must not cap a typed 1200
        expect(whatIfFigures(row(), { minutesPerRun: 1.2, runsPerDay: 1200 }).runsCappedFrom).toBeNull();
        expect(whatIfFigures(row(), { minutesPerRun: 20, runsPerDay: 0 })).toBeNull();
        expect(whatIfFigures(row(), { minutesPerRun: 20, runsPerDay: '' }).runsCappedFrom).toBeNull();
    });

    test('with no run time known the typed runs stand and nothing is capped', () => {
        const out = whatIfFigures(row({ clearSeconds: null }), { runsPerDay: 5000 });
        expect(out.runsPerDay).toBe(5000);
        expect(out.runsCappedFrom).toBeNull();
    });

    test('a row with no clear time is priced once minutes are typed, and unknown without them', () => {
        const noClear = row({ clearSeconds: null });
        expect(whatIfFigures(noClear, { minutesPerRun: 12 }).netPerRun).toBe(100_000 - 10_000 - 1_200);
        const out = whatIfFigures(noClear, { runsPerDay: 5 });
        expect(out.netPerRun).toBeNull();
        expect(out.netPerDay).toBeNull();
        expect(out.costGap).toBe('consumables');
    });

    test('a cost the row could not see stays unknown, never zero', () => {
        expect(whatIfFigures(row({ rewardsKnown: false, revenuePerRun: null }), { minutesPerRun: 10 }).costGap).toBe(
            'rewards'
        );
        const keys = whatIfFigures(row({ costGap: 'keys', keyCostPerRun: null }), { minutesPerRun: 10 });
        expect(keys.netPerDay).toBeNull();
        expect(keys.costGap).toBe('keys');
        const food = whatIfFigures(row({ consumableCostPerHour: null }), { minutesPerRun: 10 });
        expect(food.netPerRun).toBeNull();
        expect(food.costGap).toBe('consumables');
    });

    test('a negative net stays negative, and zero food is a real zero', () => {
        expect(whatIfFigures(row({ revenuePerRun: 1_000 }), { minutesPerRun: 10 }).netPerDay).toBeLessThan(0);
        expect(whatIfFigures(row({ consumableCostPerHour: 0 }), { minutesPerRun: 10 }).consumableCostPerRun).toBe(0);
    });
});

describe('a reward with no value at all', () => {
    test('a chest nothing can price counts as nothing and marks its total a minimum', () => {
        const rewards = priceRewards(
            new Map([
                ['/items/chimerical_chest', 3],
                ['/items/chimerical_refinement_chest', 0.2],
            ]),
            {
                isToken: () => false,
                valueOf: (itemHrid) => (itemHrid === '/items/chimerical_refinement_chest' ? 500 : null),
                isMinimum: () => false,
            }
        );

        expect(rewards.chestEvPerRun).toBe(100);
        expect(rewards.chestMinimum).toBe(true);
        expect(rewards.items.map((item) => item.minimum)).toEqual([true, false]);
    });
});

describe('a dungeon tier the all-zones run failed to simulate', () => {
    test('is told apart from one it never covered', () => {
        const rows = buildDungeonRoiRows({
            dungeons,
            snapshot: { zones: [], failedZones: [{ zoneHrid: DEN, difficultyTier: 0 }] },
            pricing,
        });

        expect(rows.find((row) => row.key === `${DEN}::T0`).simFailed).toBe(true);
        expect(rows.filter((row) => row.simFailed)).toHaveLength(1);
    });
});
