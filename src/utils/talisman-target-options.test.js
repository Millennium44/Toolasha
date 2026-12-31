import { describe, test, expect } from 'vitest';
import { targetLabel, targetValue, worthShowing } from './talisman-target-options.js';

const VALUES = { a: [1, 2, 3, 4, 5, 6], b: [2, 4, 6, 8, 10, 12], c: [0, 1, 1, 1, 1, 2] };
const valueOf = (hrid, grade) => VALUES[hrid][grade - 1];
const at = (grade, ...names) => names.map((hrid) => ({ hrid, minGrade: grade }));

describe('what a target is worth', () => {
    test.each([
        ['all of them', { targets: at(3, 'a', 'b'), need: 2 }, 1, 9, 9],
        ['any one: the average, and the poorest', { targets: at(3, 'a', 'b'), need: 1 }, 1, 4.5, 3],
        ['a line drawn a tenth as often counts a tenth', { targets: at(3, 'a', 'b'), need: 1 }, 0.1, 3.6 / 1.1, 3],
        ['one of two at G6', { targets: at(3, 'a', 'b'), need: 2, high: { count: 1, grade: 6 } }, 1, 13.5, 12],
        ['both at G6', { targets: at(3, 'a', 'b'), need: 2, high: { count: 2, grade: 6 } }, 1, 18, 18],
        [
            'a required line is in every set',
            { targets: [{ hrid: 'b', minGrade: 3, required: true }, ...at(3, 'a', 'c')], need: 2 },
            1,
            8,
            7,
        ],
    ])('%s', (_name, target, weightOfB, average, least) => {
        const value = targetValue(target, valueOf, (hrid) => (hrid === 'b' ? weightOfB : 1));
        expect(value.average).toBeCloseTo(average, 9);
        expect(value.least).toBeCloseTo(least, 9);
    });
});

test('a target another one beats is left out, and a long list keeps its ends', () => {
    const show = (pairs, max) =>
        worthShowing(
            pairs.map(([value, gain]) => ({ value, gain })),
            max
        ).map((o) => o.value);
    expect(
        show([
            [5, 2],
            [1, 1],
            [3, 3],
            [4, 3],
            [9, 8],
        ])
    ).toEqual([1, 3, 9]);
    expect(
        show(
            [
                [1, 1],
                [2, 1.1],
                [3, 4],
                [4, 9],
            ],
            3
        )
    ).toEqual([1, 3, 4]);
});

test('labels', () => {
    const label = (targets, need, high = null) => targetLabel({ targets, need, high });
    expect(label(at(3, 'a', 'b', 'c'), 2)).toBe('Any 2 of 3 at G3');
    expect(label([{ ...at(3, 'a')[0], required: true }, ...at(3, 'b', 'c')], 2, { count: 1, grade: 6 })).toBe(
        'Any 2 of 3 (1 required) at G3, one at G6'
    );
    expect(label(at(4, 'a', 'b'), 2)).toBe('All 2 lines at G4');
});
