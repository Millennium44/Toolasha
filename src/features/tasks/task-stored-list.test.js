import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({ default: {} }));

const { takeListChanges } = await import('./task-stored-list.js');

describe('saves that overlap', () => {
    test('an edit whose write fails goes out with the save already queued behind it', () => {
        const baseline = new Set();
        const first = takeListChanges(new Set(['a']), baseline);
        const second = takeListChanges(new Set(['a', 'b']), baseline);

        first.settle(false);
        expect(second.fold([])).toEqual(['a', 'b']);
    });

    test('a task unprotected and protected again ends up protected, whichever write lands', () => {
        const baseline = new Set(['a']);
        const off = takeListChanges(new Set(), baseline);
        const on = takeListChanges(new Set(['a']), baseline);

        expect(on.fold(off.fold(['a']))).toEqual(['a']);
        expect(on.fold(['a'])).toEqual(['a']);
    });

    test('a failed edit with nothing behind it goes out with the next save', () => {
        const baseline = new Set(['a', 'b']);
        takeListChanges(new Set(['b']), baseline).settle(false);

        expect(takeListChanges(new Set(['b', 'c']), baseline).fold(['a', 'b'])).toEqual(['b', 'c']);
    });

    test('a landed edit is not repeated over what another tab did since', () => {
        const baseline = new Set();
        const landed = takeListChanges(new Set(['a']), baseline);
        landed.fold([]);
        landed.settle(true);

        // The other tab unprotected `a` after it landed
        expect(takeListChanges(new Set(['a', 'b']), baseline).fold(['x'])).toEqual(['x', 'b']);
    });

    test('an earlier write landing keeps a later change to the same task waiting', () => {
        const baseline = new Set();
        const on = takeListChanges(new Set(['a']), baseline);
        const off = takeListChanges(new Set(), baseline);
        on.fold([]);
        on.settle(true);
        off.fold([]);
        off.settle(false);

        expect(takeListChanges(new Set(['b']), baseline).fold(['a'])).toEqual(['b']);
    });

    test('a flush answering for a write whose fold never ran does not clear its edit', () => {
        const baseline = new Set();
        // A flush of an older snapshot settles the newer queued save's promise while that save still waits
        takeListChanges(new Set(['a']), baseline).settle(true);

        expect(takeListChanges(new Set(['a', 'b']), baseline).fold(['x'])).toEqual(['x', 'a', 'b']);
    });
});
