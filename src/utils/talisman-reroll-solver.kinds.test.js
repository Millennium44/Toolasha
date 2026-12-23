import { describe, test, expect } from 'vitest';
import { ORB_ITEMS, REROLL_MODIFIERS, TALISMAN_INFO, talismanRow } from '../__fixtures__/talisman-reroll.js';
import { advise, buildProblem, encodeLines, solve } from './talisman-reroll-solver.js';

// Lines the solver cannot tell apart share one label. Changing each line's draw weight by a hair keeps every one of
// them a kind of its own, which is the solve without the sharing: both must give the same costs.

const M = (name) => `/talisman_modifiers/${name}`;
const COMBAT = '/talisman_types/combat';
const WEIGHTS = Object.fromEntries(
    Object.keys(ORB_ITEMS).map((hrid) => [
        hrid,
        /mutation|focus/.test(hrid) ? 2 : /attunement|exchange/.test(hrid) ? 1 : /binding/.test(hrid) ? 3 : 5,
    ])
);
const CORES = { '/items/basic_talisman_core': 50, '/items/advanced_talisman_core': 200 };
const NAMES = Object.values(REROLL_MODIFIERS)
    .filter((d) => d.talismanTypeHrid === COMBAT && d.weight === 1)
    .map((d) => d.hrid);
const APART = Object.fromEntries(
    Object.entries(REROLL_MODIFIERS).map(([hrid, d], i) => [hrid, { ...d, weight: d.weight * (1 + i * 1e-10) }])
);

function solved(modifierDetailMap, targets, need, lineCount, addLine, weights = WEIGHTS) {
    const built = buildProblem({
        talismanTypeHrid: COMBAT,
        lineCount,
        targets,
        need,
        info: { ...TALISMAN_INFO, maxModifierCount: 3 },
        modifierDetailMap,
        weights,
        addLine,
    });
    expect(built.status).toBe('ok');
    // The same model on both sides: Mutation weighed whatever the size, no grade clamped
    expect([built.problem, ...(built.problem.layers || [])].every((l) => !l.gradeClamped)).toBe(true);
    return solve(built.problem, { mutationStateLimit: Infinity });
}

/** Every pair of (line, grade) a two-line talisman can show the solver, with each lock */
function* talismans(lines) {
    for (let a = 0; a < lines.length; a++)
        for (let b = a + 1; b < lines.length; b++)
            for (const [g, h] of [
                [1, 2],
                [3, 3],
                [6, 1],
                [2, 5],
            ]) {
                const modifiers = [
                    { hrid: lines[a], grade: g },
                    { hrid: lines[b], grade: h },
                ];
                for (const locked of ['', lines[a], lines[b]]) yield { modifiers, locked };
            }
}

const ten = NAMES.slice(0, 10);
const CASES = [
    ['ten at one grade, any one', ten.map((hrid) => ({ hrid, minGrade: 4 })), 1],
    ['ten at one grade, two of them', ten.map((hrid) => ({ hrid, minGrade: 3 })), 2],
    [
        'required lines, two grades and a Special',
        [
            { hrid: ten[0], minGrade: 3, required: true },
            ...ten.slice(1, 5).map((hrid) => ({ hrid, minGrade: 3 })),
            ...ten.slice(5, 8).map((hrid) => ({ hrid, minGrade: 5 })),
            { hrid: M('smite'), minGrade: 1 },
        ],
        2,
    ],
];

describe('lines of one kind solved as one', () => {
    test.each(CASES)('%s: every state costs what it costs with each line apart', (_name, targets, need) => {
        const together = solved(REROLL_MODIFIERS, targets, need, 2, null);
        const apart = solved(APART, targets, need, 2, null);
        expect(together.stateCount).toBeLessThan(apart.stateCount / 3);
        let checked = 0;
        for (const { modifiers, locked } of talismans([...targets.map((t) => t.hrid), NAMES[11], NAMES[12]])) {
            const a = together.V[encodeLines(together, modifiers, locked).index];
            const b = apart.V[encodeLines(apart, modifiers, locked).index];
            expect(Math.abs(a - b)).toBeLessThan(1e-6 * Math.max(1, b));
            checked++;
        }
        expect(checked).toBeGreaterThan(600);
    });

    test('and through a line the cores add', () => {
        const targets = ten.slice(0, 6).map((hrid) => ({ hrid, minGrade: 2 }));
        const addLine = { coreWeights: CORES };
        const together = solved(REROLL_MODIFIERS, targets, 2, 2, addLine);
        const apart = solved(APART, targets, 2, 2, addLine);
        expect(together.upper).toBeTruthy();
        for (const { modifiers, locked } of talismans([...ten.slice(0, 6), NAMES[11]])) {
            const a = together.V[encodeLines(together, modifiers, locked).index];
            const b = apart.V[encodeLines(apart, modifiers, locked).index];
            expect(Math.abs(a - b)).toBeLessThan(1e-6 * Math.max(1, b));
        }
    });

    test('the chance of a roll worth keeping does not depend on which equal state was counted first', () => {
        for (const [, targets, need] of CASES) {
            const together = solved(REROLL_MODIFIERS, targets, need, 2, null);
            const apart = solved(APART, targets, need, 2, null);
            let checked = 0;
            for (const { modifiers, locked } of talismans([...targets.map((t) => t.hrid), NAMES[11]])) {
                const a = encodeLines(together, modifiers, locked).index;
                const b = encodeLines(apart, modifiers, locked).index;
                // Two orbs of equal value have chances of their own
                if (together.actOrb[a] < 0 || together.actOrb[a] !== apart.actOrb[b]) continue;
                expect(together.keepChance[a]).toBeGreaterThan(0);
                expect(Math.abs(together.keepChance[a] - apart.keepChance[b])).toBeLessThan(1e-6);
                checked++;
            }
            expect(checked).toBeGreaterThan(100);
        }
    });

    test('the advice names the lines themselves: the one to lock, the picks to focus, the line a keeper brings', () => {
        const targets = ten.map((hrid) => ({ hrid, minGrade: 1 }));
        const cheapFocus = { ...WEIGHTS, '/items/focus_orb': 0.5, '/items/binding_orb': 0.1 };
        const held = talismanRow(1, [
            { hrid: ten[9], grade: 2 },
            { hrid: NAMES[12], grade: 1 },
        ]);
        const solution = solved(REROLL_MODIFIERS, targets, 2, 2, null, cheapFocus);
        expect(advise(solution, held, targets, 2).move).toMatchObject({ kind: 'lock', modifierHrid: ten[9] });
        const next = advise(solution, { ...held, lockedModifierHrid: ten[9] }, targets, 2).move;
        // The other nine can each fill the free line, so none is named as the one to wait for
        expect(next).toMatchObject({ kind: 'orb', itemHrid: '/items/focus_orb', focusHrids: ten.slice(0, 9) });
        expect(next.keepLineHrid).toBeFalsy();

        // Two of a kind wanted, the second held and locked: every roll worth keeping brings the first
        const pair = targets.slice(0, 2);
        const row = talismanRow(1, [{ hrid: ten[1], grade: 2 }, held.modifiers[1]], { lockedModifierHrid: ten[1] });
        const move = advise(solved(REROLL_MODIFIERS, pair, 2, 2, null, cheapFocus), row, pair, 2).move;
        expect(move).toMatchObject({ kind: 'orb', focusHrids: [ten[0]], keepLineHrid: ten[0] });
    });
});
