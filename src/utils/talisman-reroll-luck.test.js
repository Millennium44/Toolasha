import { describe, test, expect } from 'vitest';
import { ORB_ITEMS, REROLL_MODIFIERS, TALISMAN_INFO, talismanRow } from '../__fixtures__/talisman-reroll.js';
import { advise, buildProblem, solveSteps } from './talisman-reroll-solver.js';
import { luckSummary, seedFrom, seededRandom, simulateLuck } from './talisman-reroll-luck.js';

const M = (name) => `/talisman_modifiers/${name}`;
const COMBAT = '/talisman_types/combat';
const WEIGHTS = Object.fromEntries(Object.entries(ORB_ITEMS).map(([hrid, item]) => [hrid, item.sellPrice]));
const line = (name, grade) => ({ hrid: M(name), grade });
const want = (name, minGrade, extra = {}) => ({ hrid: M(name), minGrade, ...extra });

function solveFor({ targets, need = null, high = null, lineCount, addLine = null, weights = WEIGHTS }) {
    const built = buildProblem({
        talismanTypeHrid: COMBAT,
        lineCount,
        targets,
        need,
        high,
        info: TALISMAN_INFO,
        modifierDetailMap: REROLL_MODIFIERS,
        weights,
        ...(addLine ? { addLine } : {}),
    });
    expect(built.status).toBe('ok');
    const runner = solveSteps(built.problem);
    let step = runner.next();
    while (!step.done) step = runner.next();
    return step.value;
}

function play(params) {
    const runner = simulateLuck(params);
    let step = runner.next();
    while (!step.done) step = runner.next();
    return step.value;
}

/** The mean of the played runs against the solver's expected value, in standard errors */
function disagreement(luck, expected) {
    const n = luck.runs;
    const variance = luck.weights.reduce((s, w) => s + (w - luck.mean) ** 2, 0) / (n - 1);
    return Math.abs(luck.mean - expected) / Math.sqrt(variance / n);
}

// Every orb cheap enough to be worth using: Focus, Mutation, Exchange and Attunement all appear in the plans
const MIXED = Object.fromEntries(
    Object.keys(WEIGHTS).map((hrid) => [
        hrid,
        /mutation|focus/.test(hrid) ? 2 : /attunement|exchange/.test(hrid) ? 1 : /binding/.test(hrid) ? 3 : 5,
    ])
);
const CORES = { '/items/basic_talisman_core': 5000, '/items/advanced_talisman_core': 20000 };

const SCENARIOS = [
    {
        name: 'one line',
        targets: [want('armor', 3)],
        talisman: talismanRow(1, [line('melee_evasion', 1), line('physical_amplify', 2), line('smite', 1)]),
    },
    {
        name: 'two lines, all of them',
        targets: [want('armor', 2), want('ability_damage', 2)],
        talisman: talismanRow(1, [line('armor', 1), line('physical_amplify', 1), line('smite', 1)]),
    },
    {
        name: 'any 2 of 3',
        targets: [want('armor', 2), want('ability_damage', 2), want('critical_rate', 2)],
        need: 2,
        talisman: talismanRow(1, [line('armor', 1), line('physical_amplify', 3), line('smite', 1)]),
    },
    {
        name: 'any 3 of 10',
        targets: Object.values(REROLL_MODIFIERS)
            .filter((d) => d.talismanTypeHrid === COMBAT && d.weight === 1)
            .slice(0, 10)
            .map((d, i) => ({ hrid: d.hrid, minGrade: i < 7 ? 3 : 2 })),
        need: 3,
        talisman: talismanRow(1, [line('smite', 1), line('echo', 2), line('fortify', 1)]),
    },
    {
        name: 'any 2 of 3, one of them at G4',
        targets: [want('armor', 2), want('ability_damage', 2), want('critical_rate', 2)],
        need: 2,
        high: { count: 1, grade: 4 },
        talisman: talismanRow(1, [line('armor', 2), line('physical_amplify', 4), line('smite', 1)]),
    },
    {
        name: 'one required, any 2 of 3, one of them at G5, a good line locked',
        targets: [want('armor', 2, { required: true }), want('ability_damage', 2), want('critical_rate', 2)],
        need: 2,
        high: { count: 1, grade: 5 },
        talisman: talismanRow(1, [line('ability_damage', 2), line('physical_amplify', 5), line('smite', 4)], {
            lockedModifierHrid: M('ability_damage'),
        }),
    },
    {
        name: 'one required, any 2 of 3',
        targets: [want('armor', 3, { required: true }), want('ability_damage', 2), want('critical_rate', 2)],
        need: 2,
        talisman: talismanRow(1, [line('armor', 1), line('ability_damage', 4), line('smite', 1)]),
    },
    {
        name: 'a locked line',
        targets: [want('armor', 3), want('ability_damage', 2)],
        talisman: talismanRow(1, [line('armor', 4), line('melee_evasion', 1), line('smite', 1)], {
            lockedModifierHrid: M('armor'),
        }),
    },
    {
        name: 'a pending roll that is not taken',
        targets: [want('armor', 3), want('ability_damage', 2)],
        talisman: talismanRow(1, [line('armor', 3), line('melee_evasion', 1), line('smite', 1)], {
            pendingModifiers: [line('armor', 1), line('melee_evasion', 1), line('smite', 1)],
        }),
    },
    {
        name: 'a pending roll that is taken',
        targets: [want('armor', 3), want('ability_damage', 2)],
        talisman: talismanRow(1, [line('armor', 1), line('melee_evasion', 1), line('smite', 1)], {
            pendingModifiers: [line('armor', 3), line('melee_evasion', 1), line('smite', 1)],
        }),
    },
    {
        name: 'lines the cores must add',
        targets: [want('armor', 2), want('ability_damage', 2), want('critical_rate', 2)],
        lineCount: 2,
        addLine: { coreWeights: CORES },
        talisman: talismanRow(1, [line('armor', 1), line('physical_amplify', 1)]),
    },
    {
        name: 'cheap orbs of every mode',
        weights: MIXED,
        targets: [want('armor', 3), want('ability_damage', 2)],
        talisman: talismanRow(1, [line('armor', 1), line('melee_evasion', 2), line('smite', 1)]),
        usesAll: ['/items/focus_orb', '/items/mutation_orb', '/items/exchange_orb', '/items/attunement_orb'],
    },
    {
        name: 'cheap orbs, lines added by cores',
        weights: MIXED,
        targets: [want('armor', 2), want('ability_damage', 2), want('critical_rate', 2)],
        lineCount: 2,
        addLine: { coreWeights: { '/items/basic_talisman_core': 50, '/items/advanced_talisman_core': 200 } },
        talisman: talismanRow(1, [line('armor', 1), line('physical_amplify', 1)]),
    },
];

describe('the played runs agree with the solver on what a plan costs', () => {
    for (const scenario of SCENARIOS) {
        test(scenario.name, () => {
            const lineCount = scenario.lineCount ?? scenario.talisman.modifiers.length;
            const solution = solveFor({ ...scenario, lineCount });
            const advice = advise(solution, scenario.talisman, scenario.targets, scenario.need ?? null);
            expect(['move', 'accept', 'discard']).toContain(advice.status);
            expect(advice.value).toBeGreaterThan(0);
            const luck = play({
                solution,
                talisman: scenario.talisman,
                targets: scenario.targets,
                need: scenario.need ?? null,
                seed: seedFrom(scenario.name),
                runs: 4000,
                maxTotalMoves: 5e6,
            });
            expect(luck.status).toBe('ok');
            expect(luck.runs).toBe(4000);
            // Four standard errors: a fixed seed, so this either always passes or always fails
            expect(disagreement(luck, advice.value)).toBeLessThan(4);
            // Each mode the plan uses was played, not skipped
            for (const hrid of scenario.usesAll || []) {
                const at = luck.hrids.indexOf(hrid);
                let total = 0;
                for (let i = 0; i < luck.runs; i++) total += luck.usage[i * luck.hrids.length + at];
                expect(total, hrid).toBeGreaterThan(0);
            }
        });
    }
});

describe('the range', () => {
    const scenario = SCENARIOS[1];
    const solution = solveFor({ ...scenario, lineCount: 3 });
    const luck = play({ solution, talisman: scenario.talisman, targets: scenario.targets, seed: 7 });

    test('the same seed plays the same runs', () => {
        const again = play({ solution, talisman: scenario.talisman, targets: scenario.targets, seed: 7 });
        expect(Array.from(again.weights)).toEqual(Array.from(luck.weights));
        expect(seededRandom(3)()).toBe(seededRandom(3)());
    });

    test('half finish within the median and nine in ten within the 90th percentile, in reference orbs', () => {
        const reference = WEIGHTS['/items/reforging_orb'];
        const summary = luckSummary(luck, { referenceWeight: reference });
        expect(summary.unit).toBe('equivalents');
        expect(summary.nine).toBeGreaterThan(summary.half);
        const sorted = Array.from(luck.weights).sort((a, b) => a - b);
        const below = (x) => sorted.filter((w) => w <= x * reference + 1e-6).length / sorted.length;
        expect(below(summary.half)).toBeGreaterThanOrEqual(0.5);
        expect(below(summary.nine)).toBeGreaterThanOrEqual(0.9);
    });

    test('in coins when every spend has a price, else in reference orbs', () => {
        const prices = Object.fromEntries(Object.keys(ORB_ITEMS).map((hrid) => [hrid, 10]));
        const coins = luckSummary(luck, { prices, referenceWeight: 1 });
        expect(coins.unit).toBe('coins');
        const missing = luckSummary(luck, { prices: { '/items/reforging_orb': 10 }, referenceWeight: 1 });
        expect(missing.unit).toBe('equivalents');
        expect(luckSummary(luck, { prices: null, referenceWeight: 0 })).toBeNull();
    });
});

describe('every way it can end without a range', () => {
    const scenario = SCENARIOS[1];
    const solution = solveFor({ ...scenario, lineCount: 3 });

    test('too few finished runs: the move budget runs out', () => {
        const result = play({ solution, talisman: scenario.talisman, targets: scenario.targets, maxTotalMoves: 50 });
        expect(result).toEqual({ status: 'omitted', reason: 'capped' });
    });

    test('runs that never finish are not a range', () => {
        const result = play({ solution, talisman: scenario.talisman, targets: scenario.targets, maxRunMoves: 2 });
        expect(result).toEqual({ status: 'omitted', reason: 'capped' });
    });

    test('a clamped grade range', () => {
        const clamped = { ...solution, problem: { ...solution.problem, gradeClamped: true } };
        expect(play({ solution: clamped, talisman: scenario.talisman, targets: scenario.targets })).toEqual({
            status: 'omitted',
            reason: 'clamped',
        });
    });

    test('a core with no price', () => {
        const target = [want('armor', 2), want('ability_damage', 2), want('critical_rate', 2)];
        const talisman = talismanRow(1, [line('armor', 1), line('physical_amplify', 1)]);
        const unpriced = solveFor({ targets: target, lineCount: 2, addLine: { coreWeights: {} } });
        expect(play({ solution: unpriced, talisman, targets: target })).toEqual({
            status: 'omitted',
            reason: 'unpricedAdd',
        });
    });

    test('no solution or no talisman', () => {
        expect(play({ solution: null, talisman: scenario.talisman, targets: scenario.targets }).status).toBe('omitted');
        expect(play({ solution, talisman: null, targets: scenario.targets }).status).toBe('omitted');
    });
});

describe('Exchange Orb', () => {
    test('two lines always trade grades, so every run takes exactly one orb', () => {
        const targets = [want('armor', 3)];
        const solution = solveFor({ targets, lineCount: 2, weights: { '/items/exchange_orb': 1 } });
        const talisman = talismanRow(1, [line('armor', 1), line('melee_evasion', 3)]);
        const luck = play({ solution, talisman, targets, seed: 7, runs: 200 });
        expect(luck.status).toBe('ok');
        expect(new Set(luck.weights)).toEqual(new Set([1]));
    });
});
