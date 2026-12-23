/**
 * The guild-shareable report.
 *
 * What matters here is what a guild reads in a chat window: no markup, no
 * padding that a proportional font will ruin, nothing mentioned that did not
 * happen, and the one figure the panel never showed — how close the party came
 * to the next tier.
 */

import { describe, test, expect } from 'vitest';

import {
    buildGuildReport,
    casterReportLines,
    describeShortfall,
    MAX_REPORT_PLAYERS,
    playerLine,
    TAKEN_BASIS_GAME,
    TAKEN_BASIS_STREAM,
} from './guild-trial-report.js';

/**
 * A breakdown as the damage module reports one.
 * @param {Object} overrides - Fields to override
 * @returns {Object} The breakdown
 */
function breakdown(overrides = {}) {
    return {
        measured: true,
        reason: 'the monster says it is a trial',
        seconds: 480,
        totalDamage: 1_000_000,
        players: [
            { index: '0', name: 'Tib', damage: 600_000, dps: 1250, share: 60, deaths: 1 },
            { index: '1', name: 'Moo', damage: 400_000, dps: 833, share: 40, deaths: 0 },
        ],
        support: {
            players: [
                { index: '0', name: 'Tib', healingDone: 0, damageTaken: 200_000, manaOuts: 0, emptyManaMs: 0 },
                {
                    index: '1',
                    name: 'Moo',
                    healingDone: 150_000,
                    damageTaken: 0,
                    manaOuts: 3,
                    emptyManaMs: 240_000,
                },
            ],
            totals: { healingDone: 150_000 },
            unattributedHealing: 25_000,
        },
        ...overrides,
    };
}

describe('a report from the game’s own totals', () => {
    // As `modalStatsForBreakdown` returns them: the wire stats, per name
    const gameStats = [
        { name: 'moo', damage: 400_000, healing: 300_000, damageTaken: 20_000 },
        { name: 'Tib', damage: 800_000, healing: 0, damageTaken: 400_000 },
        { name: 'Ada', damage: 0, healing: 0, damageTaken: 0 },
    ];

    test('ranks and shares by the game’s figures, so it agrees with the table it is copied from', () => {
        const report = buildGuildReport({
            trialName: 'Trial Badger',
            tiersCleared: 3,
            breakdown: breakdown(),
            gameStats,
        });

        expect(report).toContain('Party · 1,200,000 dmg\n');
        // Deaths and mana come off the stream row of the same name
        expect(report).toContain('1. Tib · 800,000 dmg · 67% · took 400,000 · died 1×');
        expect(report).toContain('2. moo · 400,000 dmg · 33% · healed 300,000 · took 20,000 · ran dry 3× (~4m)');
        expect(report).toContain('3. Ada · 0 dmg · 0%');
        // Whole-trial totals over a watched-stretch clock is not a rate
        expect(report).not.toContain('/s');
        expect(report).toContain('Healing · 300,000\n');
        expect(report).not.toContain('unattributed');
        expect(report).toContain(TAKEN_BASIS_GAME);
        expect(report).not.toContain(TAKEN_BASIS_STREAM);
        expect(report).toContain('end-of-trial totals');
        for (const line of report.split('\n')) expect(line.length).toBeLessThanOrEqual(120);
    });

    test('a fight whose span is known pastes a rate over the whole of it, per player and for the party', () => {
        const hour = Date.parse('2026-09-13T22:00:00Z');
        const report = buildGuildReport({
            trialName: 'Trial Hedgehog',
            breakdown: breakdown({
                endedByGame: true,
                endedAt: hour + 40 * 60_000,
                fightStartMs: hour + 5_000,
                tierStarts: { 1: hour + 5_100 },
            }),
            gameStats,
        });
        // 1,200,000 over 39m55s — never over the 480 s the stream watched
        expect(report).toContain('Party · 1,200,000 dmg in 40m · 501/s\n');
        expect(report).toContain('1. Tib · 800,000 dmg · 67% · 334/s · took 400,000');
    });

    test('with nothing measured the game’s totals are still the report', () => {
        const report = buildGuildReport({
            breakdown: breakdown({ players: [], support: { players: [] } }),
            gameStats,
        });
        expect(report).toContain('1. Tib · 800,000 dmg');
        expect(report).toContain('(the game’s own end-of-trial totals)');
        expect(report).not.toContain('Nothing was measured');
    });

    test('without totals the stream is the report, and says what its taken figure is', () => {
        const report = buildGuildReport({ breakdown: breakdown(), gameStats: [] });
        expect(report).toContain('1,250/s');
        expect(report).toContain(TAKEN_BASIS_STREAM);
        expect(report).not.toContain(TAKEN_BASIS_GAME);
    });
});

describe('describeShortfall', () => {
    test('says how far into the tier the hour left them, both ways', () => {
        const line = describeShortfall({ tier: 4, remaining: 112_000, total: 669_500 });

        expect(line).toContain('83% into T4');
        expect(line).toContain('112,000 of 669,500 HP left');
    });

    test('a tier with a sliver left is not called 100% done', () => {
        expect(describeShortfall({ tier: 6, remaining: 1000, total: 669_500 })).toContain('Stopped 99% into T6');
    });

    test('a tier that finished on the buzzer says so', () => {
        expect(describeShortfall({ tier: 4, remaining: 0, total: 669_500 })).toContain('exactly as the hour ended');
    });

    test('the unit follows the trial kind', () => {
        expect(describeShortfall({ tier: 8, remaining: 5000, total: 69_360, unit: 'work' })).toContain('work left');
    });

    test('nothing to say is null rather than a sentence about nothing', () => {
        expect(describeShortfall({ tier: null, remaining: 1, total: 2 })).toBeNull();
        expect(describeShortfall({ tier: 4, remaining: null, total: 2 })).toBeNull();
        expect(describeShortfall({ tier: 4, remaining: 1, total: 0 })).toBeNull();
        expect(describeShortfall()).toBeNull();
    });
});

describe('casterReportLines', () => {
    test('nothing credited to anyone is no lines at all', () => {
        expect(casterReportLines({ support: { players: [] } })).toEqual([]);
        expect(casterReportLines(null)).toEqual([]);
    });

    test('ranks casters by what they were credited with, and names the top few', () => {
        const lines = casterReportLines({
            support: {
                players: [
                    { name: 'Ada', healingByCaster: 1000 },
                    { name: 'Tib', healingByCaster: 5000 },
                    { name: 'Moo', healingByCaster: 0 },
                ],
            },
        });

        expect(lines).toEqual(['Healing by caster · Tib 5,000, Ada 1,000']);
    });

    test('a long tail is summarised rather than named in full', () => {
        const players = Array.from({ length: 7 }, (_, index) => ({
            name: `P${index}`,
            healingByCaster: 100 - index,
        }));
        const [line] = casterReportLines({ support: { players } });

        expect(line).toContain('P0 100, P1 99, P2 98, P3 97, P4 96');
        expect(line).toContain('+2 more');
    });

    test('"no caster in sight" gets its own line, even with no named casters at all', () => {
        const lines = casterReportLines({ support: { players: [], unplacedCasterHealing: 4_200 } });
        expect(lines).toEqual(['No caster in sight · 4,200']);
    });
});

describe('playerLine', () => {
    test('mentions only what happened', () => {
        const line = playerLine(
            { name: 'Tib', damage: 600_000, dps: 1250, share: 60, deaths: 0 },
            { healingDone: 0, damageTaken: 0, manaOuts: 0 },
            1
        );

        expect(line).toBe('1. Tib · 600,000 dmg · 60% · 1,250/s');
        expect(line).not.toContain('died');
        expect(line).not.toContain('healed');
        expect(line).not.toContain('ran dry');
    });

    test('deaths are stated plainly', () => {
        const line = playerLine({ name: 'Ada', damage: 10, deaths: 2 }, null, 3);
        expect(line).toContain('died 2×');
    });

    test('running dry carries how long it lasted', () => {
        const line = playerLine(
            { name: 'Moo', damage: 400_000, deaths: 0 },
            { healingDone: 150_000, manaOuts: 3, emptyManaMs: 240_000 },
            2
        );

        expect(line).toContain('healed 150,000');
        expect(line).toContain('ran dry 3× (~4m)');
    });

    test('kills are only mentioned when there were any', () => {
        expect(playerLine({ name: 'Tib', damage: 10, deaths: 0 }, null, 1)).not.toContain('kill');

        const one = playerLine({ name: 'Tib', damage: 10, deaths: 0, kills: 1 }, null, 1);
        expect(one).toContain('1 kill');
        expect(one).not.toContain('1 kills');

        const many = playerLine({ name: 'Tib', damage: 10, deaths: 0, kills: 3 }, null, 1);
        expect(many).toContain('3 kills');
    });
});

describe('buildGuildReport', () => {
    test('reads as something a guild can paste', () => {
        const report = buildGuildReport({
            trialName: 'Trial Chameleon',
            tiersCleared: 3,
            tier: 4,
            breakdown: breakdown(),
            shortfall: { remaining: 112_000, total: 669_500, unit: 'HP' },
        });

        expect(report).toContain('Trial Chameleon — cleared 3 tiers');
        expect(report).toContain('Party · 1,000,000 dmg in 8m');
        expect(report).toContain('1. Tib');
        expect(report).toContain('died 1×');
        expect(report).toContain('2. Moo');
        expect(report).toContain('ran dry 3×');
        expect(report).toContain('Healing · 150,000 attributed');
        expect(report).toContain('83% into T4');
        expect(report).toContain('this client’s own battle feed');
    });

    test('a player’s kills ride on their own line, only when they have any', () => {
        const report = buildGuildReport({
            breakdown: breakdown({
                players: [
                    { index: '0', name: 'Tib', damage: 600_000, dps: 1250, share: 60, deaths: 1, kills: 2 },
                    { index: '1', name: 'Moo', damage: 400_000, dps: 833, share: 40, deaths: 0, kills: 0 },
                ],
            }),
        });

        expect(report).toContain('1. Tib · 600,000 dmg · 60% · 1,250/s · 2 kills · took 200,000 · died 1×');
        expect(report.split('\n').find((line) => line.startsWith('2. Moo'))).not.toContain('kill');
    });

    test('healing by caster is its own section, drawn from the stream even over the game’s totals', () => {
        const report = buildGuildReport({
            breakdown: breakdown({
                support: {
                    players: [
                        { index: '0', name: 'Tib', healingDone: 0, damageTaken: 200_000, healingByCaster: 90_000 },
                        {
                            index: '1',
                            name: 'Moo',
                            healingDone: 150_000,
                            damageTaken: 0,
                            healingByCaster: 150_000,
                        },
                    ],
                    totals: { healingDone: 150_000 },
                    unattributedHealing: 25_000,
                    unplacedCasterHealing: 5_000,
                },
            }),
            gameStats: [
                { name: 'Tib', damage: 800_000, healing: 0, damageTaken: 400_000 },
                { name: 'Moo', damage: 400_000, healing: 300_000, damageTaken: 20_000 },
            ],
        });

        expect(report).toContain('Healing by caster · Moo 150,000, Tib 90,000');
        expect(report).toContain('No caster in sight · 5,000');
    });

    test('says how much of the party the split covers when it is only a part', () => {
        // A spectated Chameleon: seven on the roster, three with a damage row.
        // Pasted into guild chat, the three summing to 100% must not read as a
        // claim the other four did nothing
        const report = buildGuildReport({
            trialName: 'Trial Chameleon',
            tiersCleared: 11,
            breakdown: breakdown({
                source: 'spectated',
                participants: 7,
                roster: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {} },
            }),
        });

        expect(report).toContain('Only 2 of 7 attributed');
        expect(report).toContain('lower bound');
        for (const line of report.split('\n')) expect(line.length).toBeLessThanOrEqual(120);
    });

    test('a fully attributed party carries no coverage caveat', () => {
        const report = buildGuildReport({
            trialName: 'Trial Chameleon',
            breakdown: breakdown({ source: 'spectated', participants: 2 }),
        });
        expect(report).not.toContain('attributed —');
    });

    test('carries no markup and no long lines', () => {
        const report = buildGuildReport({ trialName: 'Trial Chameleon', tiersCleared: 3, breakdown: breakdown() });

        expect(report).not.toMatch(/<[a-z]/i);
        // Nothing padded out to a width a proportional font would ruin
        expect(report).not.toMatch(/ {3}/);
        for (const line of report.split('\n')) expect(line.length).toBeLessThanOrEqual(120);
    });

    test('with no measurement it pastes the estimate, labelled at the top', () => {
        // Nobody watched, so there is no measurement to paste — but a guild
        // deciding who to sign up still wants the shape, and must not mistake
        // it for the real thing
        const report = buildGuildReport({
            trialName: 'Trial Chameleon',
            tiersCleared: 4,
            tier: 5,
            breakdown: { players: [], reason: 'simulated' },
            shortfall: { remaining: 112_000, total: 669_500, unit: 'HP' },
            estimate: {
                players: [
                    { name: 'Tib', dps: 3000, share: 75 },
                    { name: 'Moo', dps: 1000, share: 25 },
                ],
                unestimated: ['Ada'],
                total: 4000,
                covered: 2,
                of: 3,
            },
        });

        // The label is the second line, where a skimmer will read it
        expect(report.split('\n')[1]).toContain('ESTIMATED FROM BUILDS');
        expect(report).toContain('nobody had the In Progress fight view open');
        expect(report).toContain('Est. party · ~4,000/s from 2 of 3 builds');
        expect(report).toContain('1. Tib · ~3,000/s · 75%');
        expect(report).toContain('No build captured, so not estimated · Ada');
        // The result itself is still worth pasting
        expect(report).toContain('83% into T5');
        expect(report).not.toContain('Nothing was measured here');
    });

    test('a trial nobody measured says so instead of printing an empty table', () => {
        const report = buildGuildReport({
            trialName: 'Trial Chameleon',
            breakdown: { players: [], reason: 'you were not in this fight' },
        });

        expect(report).toContain('Nothing was measured here');
        expect(report).toContain('you were not in this fight');
    });

    test('a large party is trimmed rather than pasted as a wall', () => {
        const many = Array.from({ length: MAX_REPORT_PLAYERS + 4 }, (_, index) => ({
            index: String(index),
            name: `P${index}`,
            damage: 1000 - index,
            deaths: 0,
        }));
        const report = buildGuildReport({ breakdown: breakdown({ players: many }) });

        expect(report).toContain(`…and 4 more`);
    });

    test('one tier cleared is singular', () => {
        expect(buildGuildReport({ tiersCleared: 1, breakdown: breakdown() })).toContain('cleared 1 tier\n');
    });

    test('past weeks are a short tail at the bottom, and only when there are any', () => {
        const report = buildGuildReport({
            trialName: 'Trial Chameleon',
            tiersCleared: 3,
            breakdown: breakdown(),
            pastWeeks: [
                { when: 'last week', combatTier: 5, skillingTier: 6, points: 1800, tokens: 825 },
                {
                    when: '2 weeks ago',
                    combatTier: null,
                    skillingTier: null,
                    points: null,
                    tokens: null,
                    foreign: true,
                },
            ],
        });

        const lines = report.split('\n');
        expect(lines[lines.length - 3]).toBe('Past weeks:');
        expect(report).toContain('Last week · combat T5 · skilling T6 · 1,800 pts · ~825 tokens each');
        // A cycle archived off another guild's record is labelled, not mixed in
        expect(report).toContain('2 weeks ago · combat — · skilling — · — pts · — tokens each · another guild’s week');

        // No history, no header about it
        expect(buildGuildReport({ breakdown: breakdown() })).not.toContain('Past weeks:');
    });

    test('the tail rides on a report nobody measured, too', () => {
        const report = buildGuildReport({
            breakdown: { players: [], reason: 'you were not in this fight' },
            pastWeeks: [{ when: 'last week', combatTier: 0, skillingTier: null, points: 0, tokens: null }],
        });

        expect(report).toContain('Nothing was measured here');
        expect(report).toContain('Past weeks:');
        // A failed week is a result and prints its zeros
        expect(report).toContain('Last week · combat T0 · skilling — · 0 pts · — tokens each');
    });

    test('each trial’s tier history follows the past weeks, and is absent when there is none', () => {
        const report = buildGuildReport({
            breakdown: breakdown(),
            pastWeeks: [{ when: 'last week', combatTier: 5, skillingTier: 6, points: 1800, tokens: null }],
            trialHistory: ['Trial Badger: T7 · — · T9 · best T9 (3 weeks ago)', 'Alchemy: T5 · best T5 (last week)'],
        });
        const lines = report.split('\n');
        expect(lines.slice(-3)).toEqual([
            'Trial history:',
            'Trial Badger: T7 · — · T9 · best T9 (3 weeks ago)',
            'Alchemy: T5 · best T5 (last week)',
        ]);
        expect(lines.indexOf('Past weeks:')).toBeLessThan(lines.indexOf('Trial history:'));
        expect(buildGuildReport({ breakdown: breakdown(), trialHistory: [] })).not.toContain('Trial history:');
    });
});
