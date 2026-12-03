import { describe, test, expect } from 'vitest';
import {
    TOMBSTONE_MAX_AGE_MS,
    pruneTombstones,
    stampAfter,
    tombstoneStamp,
    unionTombstones,
} from './deletion-tombstones.js';

describe('tombstoneStamp', () => {
    test('only a positive finite time is a stamp', () => {
        expect(tombstoneStamp(5)).toBe(5);
        expect(tombstoneStamp('7')).toBe(7);
        for (const junk of [0, -1, NaN, Infinity, 'soon', null, undefined, true, {}]) {
            expect(tombstoneStamp(junk)).toBeNull();
        }
    });
});

describe('unionTombstones', () => {
    test('keeps the later removal of each id and drops junk', () => {
        expect(unionTombstones({ a: 1, b: 9, c: 'x' }, { a: 4, b: 2, d: 3 })).toEqual({ a: 4, b: 9, d: 3 });
        expect(unionTombstones(null, [1, 2])).toEqual({});
    });
});

describe('pruneTombstones', () => {
    test('keeps the newest up to the cap, ties by id, the same whichever order they came in', () => {
        const map = { b: 10, a: 10, c: 5, d: 1 };
        const reversed = Object.fromEntries(Object.entries(map).reverse());

        expect(pruneTombstones(map, { cap: 2 })).toEqual({ a: 10, b: 10 });
        expect(pruneTombstones(reversed, { cap: 2 })).toEqual({ a: 10, b: 10 });
        expect(pruneTombstones({ a: 10, b: 10, c: 5 }, { cap: 1 })).toEqual({ a: 10 });
    });

    test('ages against the newest stamp, not the clock, so a pruned map prunes to itself', () => {
        const newest = 1_000_000_000_000;
        const map = { fresh: newest, edge: newest - TOMBSTONE_MAX_AGE_MS, old: newest - TOMBSTONE_MAX_AGE_MS - 1 };

        const pruned = pruneTombstones(map);
        expect(pruned).toEqual({ fresh: newest, edge: newest - TOMBSTONE_MAX_AGE_MS });
        expect(pruneTombstones(pruned)).toEqual(pruned);
        expect(pruneTombstones({})).toEqual({});
    });
});

describe('stampAfter', () => {
    test('is now, or one past the latest stamp it follows', () => {
        expect(stampAfter([], 100)).toBe(100);
        expect(stampAfter([50, undefined, 'junk'], 100)).toBe(100);
        expect(stampAfter([100], 100)).toBe(101);
        expect(stampAfter([150, 120], 100)).toBe(151);
    });
});
