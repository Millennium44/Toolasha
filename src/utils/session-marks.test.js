import { describe, test, expect } from 'vitest';
import { hides, marksAfterRestore, mergeMarks, putMark, readMarks, resolveMarks, writeMarks } from './session-marks.js';

const session = (attempts, at = 1) => ({ totalAttempts: attempts, lastUpdateTime: at });
const dead = (id, at, attempts) => ({ [id]: at, [`through:${attempts}:${id}`]: at });
const merged = (one, two) => writeMarks(mergeMarks(readMarks(one), readMarks(two)));
const resolved = (maps, records) => writeMarks(resolveMarks(maps, records));

/** Every shape a map can hold for one id, an older build's and a half-pruned pair among them */
const SHAPES = [
    {},
    { s: 5 },
    { s: 7 },
    dead('s', 5, 3),
    dead('s', 5, 8),
    dead('s', 7, 1),
    { 'through:3:s': 5 },
    { 'through:0:s': 7 },
    { s: 5, 'through:3:s': 7 },
    { s: 7, 'through:3:s': 5 },
    { s: 5, 'through:3:s': 5, 'through:9:s': 5 },
    { s: 7, 'through:3:s': 7, 'through:9:s': 5 },
    { 'through:1:s': 7, 'through:3:s': 5 },
    { 'restored:s': 5 },
    { 'restored:s': 6, ...dead('s', 7, 2) },
];

describe('deletion marks', () => {
    test('folding is the same in any order, grouping or repetition', () => {
        for (const a of SHAPES) {
            expect(merged(a, a)).toEqual(merged(a, {}));
            for (const b of SHAPES) {
                expect(merged(a, b)).toEqual(merged(b, a));
                expect(merged(merged(a, b), b)).toEqual(merged(a, b));
                for (const c of SHAPES) expect(merged(merged(a, b), c)).toEqual(merged(a, merged(b, c)));
            }
        }
    });

    test('two deletions keep what each saw, and a restore undoes only the ones before it', () => {
        const two = merged(dead('s', 5, 12), dead('s', 7, 10));
        expect(two).toEqual({ s: 7, 'through:10:s': 7, 'through:12:s': 5 });
        expect(hides(readMarks(two).get('s'), session(12))).toBe(true);
        // Restored between them: the later one never saw the last two attempts
        const back = readMarks(merged(two, { 'restored:s': 6 })).get('s');
        expect([hides(back, session(12)), hides(back, session(10))]).toEqual([false, true]);
    });

    test('a deletion the kept copy outlived does not outrank one that saw as much of it', () => {
        const outlived = resolved([dead('s', 7, 1), {}], [{}, { s: session(2) }]);
        expect(outlived).toEqual({ 'through:1:s': 7 });
        const held = [{ s: session(2) }, {}];
        expect(resolved([outlived, dead('s', 5, 2)], held).s).toBe(7);
        // A restore does
        expect(resolved([{ 'restored:s': 7 }, dead('s', 5, 2)], held)).toEqual({ 'restored:s': 7 });
    });

    test('an older build restores by taking the id off, and the mark that is left says so', () => {
        const { s, ...restored } = dead('s', 5, 3);
        expect(s).toBe(5);
        const held = [{ s: session(3) }, {}];
        expect(resolved([restored, dead('s', 5, 3)], held)).toEqual({ 'restored:s': 5 });
        // A later deletion stands over it
        expect(resolved([restored, dead('s', 6, 3)], held)).toEqual({ ...dead('s', 6, 3), 'restored:s': 5 });
    });

    test('a copy with more attempts than the one deleted is not hidden, the same one is', () => {
        const mark = readMarks(dead('s', 5, 3)).get('s');
        expect(hides(mark, session(3))).toBe(true);
        expect(hides(mark, session(4))).toBe(false);
        expect(hides(readMarks({ s: 5 }).get('s'), session(4))).toBe(true);
    });

    test('an outlived deletion loses its id, so an older build shows the session too', () => {
        expect(resolved([dead('s', 5, 3), {}], [{}, { s: session(4) }])).toEqual({ 'through:3:s': 5 });
        expect(resolved([dead('s', 5, 3), {}], [{}, { s: session(3) }])).toEqual(dead('s', 5, 3));
    });

    test("an older build's deletion gives way to a copy the other side holds with no mark, once", () => {
        const back = resolved([{ s: 5 }, {}], [{}, { s: session(3) }]);
        expect(back).toEqual({ 'restored:s': 5 });
        // Deleted again there: the mark says the first was seen, so this one stands
        expect(resolved([{ s: 9 }, back], [{}, { s: session(3) }])).toEqual({ s: 9, 'restored:s': 5 });
        // ...unless the copy was worked on since
        expect(resolved([{ s: 9 }, back], [{}, { s: session(4, 10) }])).toEqual({ 'restored:s': 9 });
    });

    test('a restore undoes every deletion until then and keeps the rest', () => {
        const map = marksAfterRestore({ ...dead('s', 5, 3), t: 4 }, { s: 8 }, { s: session(3), u: session(1) }, 20);
        expect(map).toEqual({ t: 4, 'restored:s': 20, 'restored:u': 20 });
        expect(merged(map, dead('s', 19, 3))['s']).toBeUndefined();
        expect(merged(map, dead('s', 21, 3))['s']).toBe(21);
        // This device's clock behind the deletion it undoes
        expect(marksAfterRestore(dead('s', 50, 3), {}, { s: session(3) }, 20)).toEqual({ 'restored:s': 50 });
    });

    test('a restore puts back what a session only names as merged into it', () => {
        const map = marksAfterRestore(
            { ...dead('s', 5, 3), ...dead('x', 5, 2) },
            {},
            { s: { ...session(5), mergedFrom: ['x'] } },
            20
        );
        expect(map).toEqual({ 'restored:s': 20, 'restored:x': 20 });
    });

    test('replacing a mark takes off every entry of its id and no other', () => {
        const map = { ...dead('s', 5, 3), 'through:9:s': 4, 'restored:s': 2, ...dead('s2', 6, 1), other: 1 };
        putMark(map, 's', null);
        expect(map).toEqual({ ...dead('s2', 6, 1), other: 1 });
    });

    test('a damaged map reads as what it does hold', () => {
        for (const map of [null, undefined, 'x', 7, [1, 2]]) expect(readMarks(map).size).toBe(0);
        expect([...readMarks({ a: 'x', b: null, c: 5 }).keys()]).toEqual(['c']);
    });
});
