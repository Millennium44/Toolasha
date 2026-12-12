import { beforeEach, describe, test, expect, vi } from 'vitest';

const disk = vi.hoisted(() => ({ list: [] }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: true, value: disk.list }),
        parseJSON: (raw) => raw,
    },
}));

const { _resetOwedLists, readStoredList, takeListChanges, withOwedChanges } = await import('./task-stored-list.js');

const KEY = 'list_a';

beforeEach(() => _resetOwedLists());

describe('saves that overlap', () => {
    test('an edit whose write fails goes out with the save already queued behind it', () => {
        const baseline = new Set();
        takeListChanges(KEY, new Set(['a']), baseline);
        const second = takeListChanges(KEY, new Set(['a', 'b']), baseline);

        // The first write never commits
        expect(second.fold([])).toEqual(['a', 'b']);
    });

    test('a task unprotected and protected again ends up protected, whichever write lands', () => {
        const baseline = new Set(['a']);
        const off = takeListChanges(KEY, new Set(), baseline);
        const on = takeListChanges(KEY, new Set(['a']), baseline);

        expect(on.fold(off.fold(['a']))).toEqual(['a']);
        expect(on.fold(['a'])).toEqual(['a']);
    });

    test('a failed edit with nothing behind it goes out with the next save', () => {
        const baseline = new Set(['a', 'b']);
        takeListChanges(KEY, new Set(['b']), baseline).fold(['a', 'b']);

        expect(takeListChanges(KEY, new Set(['b', 'c']), baseline).fold(['a', 'b'])).toEqual(['b', 'c']);
    });

    test('a landed edit is not repeated over what another tab did since', () => {
        const baseline = new Set();
        const landed = takeListChanges(KEY, new Set(['a']), baseline);
        landed.fold([]);
        landed.onLanded();

        // The other tab unprotected `a` after it landed
        expect(takeListChanges(KEY, new Set(['a', 'b']), baseline).fold(['x'])).toEqual(['x', 'b']);
    });

    test('an earlier write landing keeps a later change to the same task waiting', () => {
        const baseline = new Set();
        const on = takeListChanges(KEY, new Set(['a']), baseline);
        const off = takeListChanges(KEY, new Set(), baseline);
        on.fold([]);
        on.onLanded();
        off.fold([]);

        expect(takeListChanges(KEY, new Set(['b']), baseline).fold(['a'])).toEqual(['b']);
    });

    test('a write that never commits leaves its edit to go out with the next', () => {
        const baseline = new Set();
        takeListChanges(KEY, new Set(['a']), baseline);

        expect(takeListChanges(KEY, new Set(['a', 'b']), baseline).fold(['x'])).toEqual(['x', 'a', 'b']);
    });
});

describe('a list read again while a change is still owed', () => {
    test('holds the change, for its own key only', () => {
        takeListChanges(KEY, new Set(['b']), new Set(['a']));

        expect(withOwedChanges(KEY, ['a', 'x'])).toEqual(['x', 'b']);
        expect(withOwedChanges('list_b', ['a', 'x'])).toEqual(['a', 'x']);
    });

    test('reads as stored once the change landed', () => {
        takeListChanges(KEY, new Set(['a']), new Set()).onLanded();

        expect(withOwedChanges(KEY, ['x'])).toEqual(['x']);
    });

    test('a change that lands after the reload is not written again over another tab', () => {
        const late = takeListChanges(KEY, new Set(['a']), new Set());
        const list = new Set(withOwedChanges(KEY, []));
        const baseline = new Set(list);
        late.onLanded();

        // The other tab took `a` off since; this one then adds `b`
        list.add('b');
        expect(takeListChanges(KEY, list, baseline).fold([])).toEqual(['b']);
    });

    test('a stored list joined before a write leaves out a removal still owed', async () => {
        disk.list = ['a', 'b'];
        takeListChanges(KEY, new Set(['b']), new Set(['a', 'b']));

        expect(await readStoredList(KEY)).toEqual(['b']);
    });
});
