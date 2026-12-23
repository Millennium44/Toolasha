import { describe, expect, test } from 'vitest';

import {
    runFixedOutcomeTrials,
    runLevelWalkTrials,
    runBatch,
    buildChunkTasks,
    mergeRuinChunks,
    WORKER_SCRIPT,
} from './risk-of-ruin-worker-manager.js';
import { createSeededRng, drawFromDistribution } from './risk-of-ruin-engine.js';

describe('indexed outcome draw', () => {
    // The walk the index replaced: from the first outcome, every draw
    const walked = (model) => {
        const rng = createSeededRng(model.rngSeed);
        const out = { ruinCount: 0, trials: model.trials, totalRuinSteps: 0, undecidedCount: 0, ruinStepCounts: [] };
        for (let trial = 0; trial < model.trials; trial++) {
            let balance = model.startingBalance;
            let step = 0;
            let ruined = false;
            while (step < model.maxSteps && step < model.targetActionCount) {
                balance += drawFromDistribution(model.outcomeDistribution, rng).net;
                step += 1;
                if (balance <= 0) {
                    ruined = true;
                    break;
                }
            }
            if (ruined) {
                out.ruinCount += 1;
                out.totalRuinSteps += step;
                out.ruinStepCounts[step] = (out.ruinStepCounts[step] || 0) + 1;
            } else if (step < model.targetActionCount) {
                out.undecidedCount += 1;
            }
        }
        return out;
    };
    const workerRunBatch = new Function('self', `${WORKER_SCRIPT}; return runBatch;`)({});

    const uneven = (count, seed, scale) => {
        const rng = createSeededRng(seed);
        const weights = Array.from({ length: count }, () => (rng() < 0.2 ? 0 : rng()));
        const total = weights.reduce((sum, w) => sum + w, 0) || 1;
        return weights.map((w, i) => ({ prob: (w / total) * scale, net: Math.round((rng() - 0.52) * 1000) + i }));
    };

    test.each([
        ['one outcome', [{ prob: 1, net: -30 }]],
        ['5,000 equal samples', Array.from({ length: 5000 }, (_, i) => ({ prob: 1 / 5000, net: (i % 41) - 22 }))],
        ['uneven with zero-probability entries', uneven(37, 5, 1)],
        ['probabilities summing short of 1', uneven(9, 11, 0.6)],
        ['probabilities summing past 1', uneven(9, 13, 1.4)],
        [
            'zero-probability first and last',
            [
                { prob: 0, net: 500 },
                { prob: 1, net: -7 },
                { prob: 0, net: 900 },
            ],
        ],
    ])('gives the walk result for %s, in both copies', (_name, outcomeDistribution) => {
        const seen = { ruined: 0, survived: 0, undecided: 0 };
        for (let rngSeed = 1; rngSeed <= 20; rngSeed++) {
            for (const startingBalance of [60, 2000, 1e9]) {
                const model = {
                    type: 'fixedOutcome',
                    startingBalance,
                    trials: 20,
                    maxSteps: 300,
                    targetActionCount: rngSeed % 2 ? 200 : 400,
                    rngSeed,
                    outcomeDistribution,
                };
                const expected = walked(model);
                expect(runBatch(model)).toEqual(expected);
                expect(workerRunBatch(model)).toEqual(expected);
                seen.ruined += expected.ruinCount;
                seen.undecided += expected.undecidedCount;
                seen.survived += expected.trials - expected.ruinCount - expected.undecidedCount;
            }
        }
        expect(seen.undecided).toBeGreaterThan(0);
        expect(seen.survived).toBeGreaterThan(0);
        expect(seen.ruined).toBeGreaterThan(0);
    });
});

describe('runFixedOutcomeTrials', () => {
    test('matches the exact two-barrier gambler-ruin probability (cross-checks the main engine)', () => {
        const winProb = 0.6;
        const startingBalance = 4;
        const target = 6; // action count, since fixedOutcome walks a step count, not a balance barrier
        const outcomeDistribution = [
            { prob: winProb, net: 1 },
            { prob: 1 - winProb, net: -1 },
        ];

        const rng = createSeededRng(42);
        const result = runFixedOutcomeTrials(
            { startingBalance, trials: 200000, maxSteps: 100000, outcomeDistribution, targetActionCount: target },
            rng
        );

        // Exact ruin probability via DP over (step, balance) alive-mass, absorbing at balance
        // <= 0. A naive bitmask enumeration over all 2^6 win/loss sequences overcounts early-
        // ruin paths (it double-counts "irrelevant" trailing flips that never actually happen
        // once the walk is absorbed), so this DP is the correct hand-checkable reference.
        let alive = new Map([[startingBalance, 1]]);
        let exactRuin = 0;
        for (let step = 0; step < target; step++) {
            const next = new Map();
            for (const [balance, p] of alive) {
                for (const { prob, net } of outcomeDistribution) {
                    const nextBalance = balance + net;
                    const nextProb = p * prob;
                    if (nextBalance <= 0) {
                        exactRuin += nextProb;
                    } else {
                        next.set(nextBalance, (next.get(nextBalance) || 0) + nextProb);
                    }
                }
            }
            alive = next;
        }

        expect(Math.abs(result.ruinCount / result.trials - exactRuin)).toBeLessThan(0.005);
    });

    test('reports undecided when neither ruin nor the target is reached within maxSteps', () => {
        const rng = createSeededRng(1);
        const result = runFixedOutcomeTrials(
            {
                startingBalance: 1000,
                trials: 10,
                maxSteps: 3,
                outcomeDistribution: [{ prob: 1, net: -1 }],
                targetActionCount: 100,
            },
            rng
        );

        expect(result.ruinCount).toBe(0);
        expect(result.undecidedCount).toBe(10);
    });
});

describe('runLevelWalkTrials', () => {
    test('an exactly affordable final enhancement succeeds at zero remaining gold', () => {
        const result = runLevelWalkTrials(
            {
                startingBalance: 1000,
                trials: 10,
                maxSteps: 2,
                perLevelOutcomeDistributions: [[{ prob: 1, nextLevel: 1, net: -1000 }]],
                targetLevel: 1,
                startLevel: 0,
            },
            createSeededRng(1)
        );
        expect(result.ruinCount).toBe(0);
        expect(result.undecidedCount).toBe(0);
    });
    test('always ruins immediately when the only outcome is a guaranteed loss exceeding balance', () => {
        const rng = createSeededRng(1);
        const result = runLevelWalkTrials(
            {
                startingBalance: 50,
                trials: 100,
                maxSteps: 10,
                perLevelOutcomeDistributions: [[{ prob: 1, nextLevel: 1, net: -100 }]],
                targetLevel: 1,
                startLevel: 0,
            },
            rng
        );

        expect(result.ruinCount).toBe(100);
        expect(result.ruinStepCounts[1]).toBe(100);
    });

    test('always succeeds when the only outcome is a guaranteed win reaching target level', () => {
        const rng = createSeededRng(1);
        const result = runLevelWalkTrials(
            {
                startingBalance: 50,
                trials: 100,
                maxSteps: 10,
                perLevelOutcomeDistributions: [[{ prob: 1, nextLevel: 1, net: -10 }]],
                targetLevel: 1,
                startLevel: 0,
            },
            rng
        );

        expect(result.ruinCount).toBe(0);
        expect(result.undecidedCount).toBe(0);
    });
});

describe('runBatch', () => {
    test('is certain ruin when starting balance is already non-positive', () => {
        const result = runBatch({ startingBalance: 0, trials: 42, type: 'fixedOutcome' });
        expect(result.ruinCount).toBe(42);
        expect(result.trials).toBe(42);
        // Regression: this used to be the literal [0] (a one-element array holding the number
        // 0) instead of a step-indexed count of all 42 trials at step 0, which merges into
        // mergeRuinChunks/findPeakExposureStep as "no ruin ever recorded" despite ruinCount
        // reporting every trial as ruined.
        expect(result.ruinStepCounts).toEqual([42]);
    });

    test('dispatches to the level-walk path for type "levelWalk"', () => {
        const result = runBatch({
            startingBalance: 50,
            trials: 5,
            maxSteps: 10,
            rngSeed: 1,
            type: 'levelWalk',
            perLevelOutcomeDistributions: [[{ prob: 1, nextLevel: 1, net: -100 }]],
            targetLevel: 1,
            startLevel: 0,
        });
        expect(result.ruinCount).toBe(5);
    });

    test('dispatches to the fixed-outcome path for any other type', () => {
        const result = runBatch({
            startingBalance: 50,
            trials: 5,
            maxSteps: 10,
            rngSeed: 1,
            type: 'fixedOutcome',
            outcomeDistribution: [{ prob: 1, net: -100 }],
            targetActionCount: 10,
        });
        expect(result.ruinCount).toBe(5);
    });
});

describe('buildChunkTasks', () => {
    test('splits trials evenly across the pool with a distinct rngSeed per chunk', () => {
        const tasks = buildChunkTasks({ trials: 100, rngSeed: 1 }, 4);
        expect(tasks).toHaveLength(4);
        expect(tasks.map((t) => t.model.trials)).toEqual([25, 25, 25, 25]);
        const seeds = tasks.map((t) => t.model.rngSeed);
        expect(new Set(seeds).size).toBe(4);
    });

    test('distributes the remainder across the first chunks', () => {
        const tasks = buildChunkTasks({ trials: 10, rngSeed: 1 }, 3);
        expect(tasks.map((t) => t.model.trials)).toEqual([4, 3, 3]);
    });

    test('never creates more chunks than there are trials', () => {
        const tasks = buildChunkTasks({ trials: 2, rngSeed: 1 }, 8);
        expect(tasks).toHaveLength(2);
        expect(tasks.every((t) => t.model.trials === 1)).toBe(true);
    });
});

describe('mergeRuinChunks', () => {
    test('sums counts and merges the ruin-step histogram index-wise', () => {
        const merged = mergeRuinChunks([
            { ruinCount: 3, trials: 10, totalRuinSteps: 9, undecidedCount: 1, ruinStepCounts: [, 2, 1] },
            { ruinCount: 2, trials: 10, totalRuinSteps: 4, undecidedCount: 0, ruinStepCounts: [, 1, , 1] },
        ]);

        expect(merged.ruinCount).toBe(5);
        expect(merged.trials).toBe(20);
        expect(merged.undecidedCount).toBe(1);
        expect(merged.ruinProbability).toBe(0.25);
        expect(merged.meanStepsToRuin).toBe((9 + 4) / 5);
        expect(merged.ruinStepCounts[1]).toBe(3);
        expect(merged.ruinStepCounts[2]).toBe(1);
        expect(merged.ruinStepCounts[3]).toBe(1);
    });

    test('reports null meanStepsToRuin when nothing ever ruined', () => {
        const merged = mergeRuinChunks([
            { ruinCount: 0, trials: 5, totalRuinSteps: 0, undecidedCount: 5, ruinStepCounts: [] },
        ]);
        expect(merged.meanStepsToRuin).toBeNull();
        expect(merged.ruinProbability).toBe(0);
    });
});
