import { describe, test, expect } from 'vitest';
import {
    validateTrialScenario,
    skillingSuccessAtTier,
    skillingWorkPerSecond,
    skillingPool,
    fitSkillingSuccessCurve,
    anchorSkillingSuccessCurve,
    summarizeTrialRuns,
} from './guild-trial-model.js';
import { simulateGuildSkilling } from './engine/guild-skilling-simulator.js';
import { RECORDED_SKILLING_CURVES } from './guild-trial-rebalance.fixture.js';

const member = {
    name: 'Test',
    referenceTier: 1,
    successRate: 1,
    successLossPerTier: 0,
    workPower: 100,
    actionSeconds: 1,
    doubleChance: 0,
};
// Footers recorded before the 2026-12-04 patch, under a 0.8 base: the model takes the base as a parameter
const RECORDED_BASE = 0.8;
const scenario = (overrides = {}) => ({
    kind: 'skilling',
    trialHrid: '/guild_skilling/crafting',
    baseWork: 100,
    seconds: 10,
    runs: 2,
    seed: 1,
    members: [member],
    ...overrides,
});

describe('guild work pool simulation', () => {
    test('includes the participant work increase and discards surplus between tiers', () => {
        const result = simulateGuildSkilling(scenario());
        expect(result.medianHighestTier).toBe(5); // each tier requires two 100-work actions
        expect(result.tiers[0].meanClearSeconds).toBe(2);
        expect(result.meanBasePoints).toBe(600);
        expect(result.outcomes.timeout).toBe(2);
    });
    test('scales the work pool by every signup, not only the members with a reading', () => {
        // 6 signups, 1 loaded reading: the game scales work by 1.06, not 1.01.
        const sixSignups = validateTrialScenario(scenario({ baseWork: 40000, participantCount: 6 }));
        expect(skillingPool(sixSignups, 1)).toBeCloseTo(42400, 6);
        expect(skillingPool(sixSignups, 3)).toBeCloseTo(40000 * 1.2 * 1.06, 6);
        expect(skillingPool(validateTrialScenario(scenario({ baseWork: 40000 })), 1)).toBeCloseTo(40400, 6);
        // Six signups need 4.24 actions of 100 work at T1 with base 400, so five actions clear it.
        const result = simulateGuildSkilling(scenario({ baseWork: 400, seconds: 5, participantCount: 6 }));
        expect(result.tiers[0].meanClearSeconds).toBe(5);
        expect(result.workParticipants).toBe(6);
        expect(() => validateTrialScenario(scenario({ participantCount: 0 }))).toThrow(/work scaling/);
    });
    test('double progress is rolled once on a successful action', () => {
        const result = simulateGuildSkilling(scenario({ seconds: 1, members: [{ ...member, doubleChance: 1 }] }));
        expect(result.medianHighestTier).toBe(1);
        expect(result.tiers[0].meanClearSeconds).toBe(1);
    });
    test('does not award actions beyond the remaining budget', () => {
        const result = simulateGuildSkilling(scenario({ seconds: 1.9 }));
        expect(result.medianHighestTier).toBe(0);
        expect(result.meanBasePoints).toBeCloseTo((100 / 101) * 100);
        expect(result.meanBankedBasePoints).toBe(0);
        expect(result.meanPartialBasePoints).toBeCloseTo((100 / 101) * 100);
    });
    test('includes an action on the exact deadline', () => {
        expect(simulateGuildSkilling(scenario({ seconds: 2 })).medianHighestTier).toBe(1);
    });
    test('includes a decimal action schedule whose 15th action lands on the exact deadline', () => {
        const result = simulateGuildSkilling(
            scenario({ seconds: 1.5, baseWork: 1400, members: [{ ...member, actionSeconds: 0.1 }] })
        );
        expect(result.medianHighestTier).toBe(1);
        expect(result.tiers[0].meanClearSeconds).toBeCloseTo(1.5, 10);
    });
    test('includes the 119th recorded 4.464-second action at its exact deadline', () => {
        // The captured guild_skilling_updated message records actionTimeMs: 4464.
        const result = simulateGuildSkilling(
            scenario({
                seconds: 531.216,
                baseWork: 40000,
                members: [{ ...member, workPower: 340, actionSeconds: 4.464 }],
            })
        );
        expect(result.medianHighestTier).toBe(1);
        expect(result.tiers[0].meanClearSeconds).toBeCloseTo(531.216, 10);
    });
    test('includes a count-derived 4.464-second action at its millisecond deadline', () => {
        const result = simulateGuildSkilling(
            scenario({ seconds: 13.392, baseWork: 100, members: [{ ...member, workPower: 34, actionSeconds: 4.464 }] })
        );
        expect(result.medianHighestTier).toBe(1);
        expect(result.tiers[0].meanClearSeconds).toBeCloseTo(13.392, 10);
    });
    test('stops at tier 21, with an hour cap shared across tiers', () => {
        const result = simulateGuildSkilling(scenario({ baseWork: 1, seconds: 3600 }));
        expect(result.medianHighestTier).toBe(21);
        expect(result.meanSeconds).toBe(21);
        expect(result.meanBasePoints).toBe(2200);
        expect(result.outcomes['max-tier']).toBe(2);
    });
    test('uses each member’s own action clock and probability', () => {
        const result = simulateGuildSkilling(
            scenario({ seconds: 2, baseWork: 200, members: [member, { ...member, actionSeconds: 2 }] })
        );
        expect(result.medianHighestTier).toBe(1);
    });
    test('seeded runs reproduce stochastic outcomes without editing inputs', () => {
        const input = scenario({ runs: 20, members: [{ ...member, successRate: 0.5, doubleChance: 0.1 }] });
        const before = structuredClone(input);
        expect(simulateGuildSkilling(input)).toEqual(simulateGuildSkilling(input));
        expect(input).toEqual(before);
    });
    test('anchors a recorded tier-10 success rate and applies the floor', () => {
        const m = { ...member, referenceTier: 10, successRate: 0.08, successLossPerTier: 0.08 };
        expect(skillingSuccessAtTier(m, 1)).toBeCloseTo(0.8);
        expect(skillingSuccessAtTier(m, 11)).toBe(0.05);
        expect(skillingWorkPerSecond([{ ...m, workPower: 161, actionSeconds: 4.46 }], 10)).toBeCloseTo(
            (161 * 0.08) / 4.46
        );
    });
    test.each(RECORDED_SKILLING_CURVES)('matches $skill success and work pools recorded on $recordedOn', (curve) => {
        const m = {
            ...member,
            effectiveLevel: curve.effectiveLevel,
            successBonus: curve.successBonus,
            baseRate: RECORDED_BASE,
        };
        for (const reading of curve.readings) {
            expect(skillingSuccessAtTier(m, reading.tier)).toBeCloseTo(reading.successRate, 10);
            expect(
                skillingPool(scenario({ baseWork: 40000, members: Array(curve.participants).fill(m) }), reading.tier)
            ).toBeCloseTo(reading.targetWorkValue, 5);
        }
    });
    test.each(RECORDED_SKILLING_CURVES)('recovers the $skill curve only from the recorded success bend', (recorded) => {
        const curve = fitSkillingSuccessCurve(recorded.readings, RECORDED_BASE);
        expect(curve.effectiveLevel).toBeCloseTo(recorded.effectiveLevel, 8);
        expect(curve.successBonus).toBeCloseTo(recorded.successBonus, 8);
    });
    test.each(RECORDED_SKILLING_CURVES.filter((curve) => curve.successBonus === 0))(
        'one uncapped $skill reading ($recordedOn) anchors the two-slope game curve, not a flat decline',
        (recorded) => {
            for (const reading of recorded.readings.filter((r) => r.successRate > 0.05 && r.successRate < 1)) {
                const curve = anchorSkillingSuccessCurve(reading, 0, RECORDED_BASE);
                expect(curve.effectiveLevel).toBeCloseTo(recorded.effectiveLevel, 8);
                expect(curve.successLowerBound).toBe(false);
                const m = { ...member, ...curve, baseRate: RECORDED_BASE };
                for (const other of recorded.readings)
                    expect(skillingSuccessAtTier(m, other.tier)).toBeCloseTo(other.successRate, 10);
            }
        }
    );
    test('a reading below the effective level declines 4 points a tier until the bend, then 8', () => {
        // Alchemy, effective level 107: tier 1 (level 100) reads 82.8%.
        const m = validateTrialScenario(
            scenario({
                skillingBaseRate: RECORDED_BASE,
                members: [
                    { ...member, ...anchorSkillingSuccessCurve({ tier: 1, successRate: 0.828 }, 0, RECORDED_BASE) },
                ],
            })
        ).members[0];
        expect(m.effectiveLevel).toBeCloseTo(107);
        expect(skillingSuccessAtTier(m, 2)).toBeCloseTo(0.776, 10); // flat -8 would give 0.748
        expect(skillingSuccessAtTier(m, 3)).toBeCloseTo(0.696, 10);
    });
    test('a capped reading anchors the least consistent level and marks results as a lower bound', () => {
        const curve = anchorSkillingSuccessCurve({ tier: 3, successRate: 1 }, 0, RECORDED_BASE);
        expect(curve).toEqual({ effectiveLevel: 170, successBonus: 0, successLowerBound: true });
        const m = { ...member, ...curve, baseRate: RECORDED_BASE };
        expect(skillingSuccessAtTier(m, 3)).toBe(1);
        expect(skillingSuccessAtTier(m, 4)).toBeCloseTo(0.96, 10); // -4 per tier up to level 170
        expect(skillingSuccessAtTier(m, 8)).toBeCloseTo(0.8, 10);
        expect(skillingSuccessAtTier(m, 9)).toBeCloseTo(0.72, 10); // -8 per tier above it
        expect(simulateGuildSkilling(scenario({ members: [m] })).lowerBound).toBe(true);
        expect(simulateGuildSkilling(scenario()).lowerBound).toBe(false);
        expect(anchorSkillingSuccessCurve({ tier: 3, successRate: 1.2 })).toBeNull();
    });
    test('a capped Enhancing reading stays a lower bound under the success bonus Enhancing carries', () => {
        // Recorded Enhancing bonus 0.045; level 141 is the least that caps tier 1 with it.
        const truth = { effectiveLevel: 141, successBonus: 0.045, baseRate: RECORDED_BASE };
        expect(skillingSuccessAtTier(truth, 1)).toBe(1);
        const curve = anchorSkillingSuccessCurve(
            { trialHrid: '/guild_skilling/enhancing', tier: 1, successRate: 1 },
            0,
            RECORDED_BASE
        );
        expect(curve.successLowerBound).toBe(true);
        for (let tier = 1; tier <= 21; tier++) {
            expect(skillingSuccessAtTier({ ...curve, baseRate: RECORDED_BASE }, tier)).toBeLessThanOrEqual(
                skillingSuccessAtTier(truth, tier) + 1e-12
            );
        }
        // A skill with no recorded bonus keeps the gentler no-bonus bound.
        const milking = { trialHrid: '/guild_skilling/milking', tier: 1, successRate: 1 };
        expect(anchorSkillingSuccessCurve(milking, 0, RECORDED_BASE)).toEqual({
            effectiveLevel: 150,
            successBonus: 0,
            successLowerBound: true,
        });
    });
    test('does not claim to calibrate capped, linear, or inconsistent success readings', () => {
        expect(
            fitSkillingSuccessCurve([
                { tier: 1, successRate: 1 },
                { tier: 2, successRate: 1 },
            ])
        ).toBeNull();
        expect(
            fitSkillingSuccessCurve([
                { tier: 10, successRate: 0.08 },
                { tier: 11, successRate: 0.05 },
            ])
        ).toBeNull();
        expect(
            fitSkillingSuccessCurve([
                { tier: 1, successRate: 0.8 },
                { tier: 2, successRate: 0.72 },
            ])
        ).toBeNull();
        expect(
            fitSkillingSuccessCurve([
                { tier: 1, successRate: 0.828 },
                { tier: 2, successRate: 0.776 },
                { tier: 3, successRate: 0.7 },
            ])
        ).toBeNull();
    });
    test('includes progress on the unfinished tier once, alongside banked tiers', () => {
        const result = summarizeTrialRuns(validateTrialScenario(scenario({ startTier: 3 })), [
            {
                highestTier: 2,
                seconds: 10,
                reason: 'timeout',
                tiers: [{ tier: 3, cleared: false, seconds: 10, progressFraction: 0.6 }],
            },
        ]);
        expect(result.meanBankedBasePoints).toBe(300);
        expect(result.meanPartialBasePoints).toBe(30);
        expect(result.meanBasePoints).toBe(330);
        expect(result.tiers[0].meanProgressFraction).toBe(0.6);
    });
    test('rejects unusable inputs and bounds expensive scenarios', () => {
        expect(() => validateTrialScenario(scenario({ members: [] }))).toThrow('Add between');
        expect(() => validateTrialScenario(scenario({ startTier: 22 }))).toThrow('Starting tier');
        expect(() => validateTrialScenario(scenario({ members: [{ ...member, actionSeconds: 0 }] }))).toThrow(
            'Work time'
        );
        expect(() =>
            validateTrialScenario(
                scenario({ seconds: 3600, runs: 200, members: Array(100).fill({ ...member, actionSeconds: 0.1 }) })
            )
        ).toThrow('Reduce the runs');
        expect(() =>
            validateTrialScenario(scenario({ buildingBuffs: [{ typeHrid: '/buff_types/damage', ratioBoost: NaN }] }))
        ).toThrow('Buff ratio');
    });
    test('rejects a skilling setup whose trial identifier is not a full game hrid', () => {
        expect(() => validateTrialScenario(scenario({ trialHrid: 'crafting' }))).toThrow('Choose a skilling trial');
    });
    test.each(['equipment', 'houseRooms'])('rejects a combat build whose %s map is an array', (key) => {
        const dto = { equipment: {}, abilities: [], houseRooms: {}, [key]: [] };
        for (const skill of ['stamina', 'intelligence', 'attack', 'defense', 'melee', 'ranged', 'magic']) {
            dto[`${skill}Level`] = 100;
        }
        expect(() =>
            validateTrialScenario({ kind: 'combat', trialHrid: '/guild_combat/badger', members: [{ dto }] })
        ).toThrow('complete combat build');
    });
    test('later-tier clear odds include earlier losses; conditional time does not', () => {
        const result = summarizeTrialRuns(validateTrialScenario(scenario()), [
            {
                highestTier: 2,
                seconds: 5,
                reason: 'timeout',
                tiers: [
                    { tier: 1, cleared: true, seconds: 2 },
                    { tier: 2, cleared: true, seconds: 3 },
                ],
            },
            { highestTier: 0, seconds: 10, reason: 'timeout', tiers: [{ tier: 1, cleared: false, seconds: 10 }] },
        ]);
        expect(result.tiers[1].clearChance).toBe(0.5);
        expect(result.tiers[1].reachChance).toBe(0.5);
        expect(result.tiers[1].meanClearSeconds).toBe(3);
        expect(result.lowHighestTier).toBe(0);
        expect(result.highHighestTier).toBe(2);
    });
});
