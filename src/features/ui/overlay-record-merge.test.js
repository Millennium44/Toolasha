import { describe, test, expect } from 'vitest';
import { overlayChanges, applyOverlayChanges } from './overlay-record-merge.js';

/** Save `after` into `stored`, as a tab that last held `before` does */
const save = (stored, before, after, options) =>
    applyOverlayChanges(
        stored,
        overlayChanges(before, after, options).map(([, change]) => change)
    );

describe('a field or row that is missing', () => {
    test('one this tab never held is left alone', () => {
        const before = { visible: { a: true }, span: {} };
        const stored = { visible: { a: true, b: false }, span: { b: 3 }, luckOnlyPlayer: true };
        expect(save(stored, before, { ...before, textScale: 90 })).toEqual({ ...stored, textScale: 90 });
    });

    test('one this tab took out is taken out, and only that one', () => {
        const before = { zoom: { a: 120, b: 90 }, positions: {} };
        const after = { zoom: { b: 90 } };
        expect(save({ zoom: { a: 120, b: 90, c: 110 }, positions: {} }, before, after)).toEqual({
            zoom: { b: 90, c: 110 },
        });
    });

    test('null and zero are values, not a missing field', () => {
        expect(save({ dockHeightPx: 300 }, { dockHeightPx: 200 }, { dockHeightPx: null })).toEqual({
            dockHeightPx: null,
        });
    });

    test('a map the store lacks, or holds as something else, takes the edit', () => {
        const change = [{ visible: {} }, { visible: { a: false } }];
        expect(save({}, ...change)).toEqual({ visible: { a: false } });
        expect(save({ visible: null }, ...change)).toEqual({ visible: { a: false } });
    });
});

test('nothing changed writes back what is stored', () => {
    const held = { order: ['a', 'b'], visible: { a: true }, columns: 2 };
    const stored = { order: ['b', 'x'], visible: { a: false }, columns: 4 };
    expect(save(stored, held, structuredClone(held))).toEqual(stored);
});

test('the stored record handed in is not changed', () => {
    const stored = { order: ['a', 'b'], visible: { a: true } };
    const copy = structuredClone(stored);
    save(stored, stored, { order: ['b', 'a'], visible: { a: false } });
    expect(stored).toEqual(copy);
});

describe('order', () => {
    const moved = (stored, from, to) => save({ order: stored }, { order: from }, { order: to }).order;

    test('duplicates and things that are not rows are dropped on the way', () => {
        expect(moved(['a', 'a', null, '', 'b', 'b', 'c'], ['a', 'b', 'c'], ['b', 'a', 'c'])).toEqual(['b', 'a', 'c']);
    });

    test('a store with no order takes this tab’s', () => {
        expect(moved(undefined, ['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['c', 'a', 'b']);
    });

    test('rows this tab took out go, rows it never knew stay', () => {
        expect(moved(['a', 'x', 'b', 'c'], ['a', 'b', 'c'], ['a', 'c'])).toEqual(['a', 'x', 'c']);
    });

    test('over any stored order: exact when nobody else moved, and never a row lost or doubled', () => {
        let seed = 7;
        const random = (below) => (seed = (seed * 48271) % 2147483647) % below;
        const shuffle = (list) => {
            const left = [...list];
            const out = [];
            while (left.length) out.push(...left.splice(random(left.length), 1));
            return out;
        };
        const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
        for (let round = 0; round < 500; round++) {
            const from = shuffle(rows);
            const to = shuffle(rows);
            expect(moved(from, from, to)).toEqual(to);
            const other = shuffle([...rows.slice(random(4)), 'x', 'y']);
            const once = moved(other, from, to);
            expect([...once].sort()).toEqual([...rows, 'x', 'y'].sort());
            // A write retried after it had landed changes nothing more
            expect(moved(once, from, to)).toEqual(once);
        }
    });
});
