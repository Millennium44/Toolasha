import { describe, expect, it } from 'vitest';
import { createOwedEdits, createOwedScopes, foldWantedList, readStoredShape } from './owed-edits.js';

const listSave = (owed, whole) => owed.take({ shape: 'array', whole, apply: foldWantedList });

describe('readStoredShape', () => {
    it('reads arrays, objects and JSON strings of them, and nothing else', () => {
        expect(readStoredShape(['a'], 'array')).toEqual(['a']);
        expect(readStoredShape('["a"]', 'array')).toEqual(['a']);
        expect(readStoredShape({ a: 1 }, 'object')).toEqual({ a: 1 });
        expect(readStoredShape('{"a":1}', 'object')).toEqual({ a: 1 });
        expect(readStoredShape(undefined, 'array')).toBeNull();
        expect(readStoredShape(null, 'object')).toBeNull();
        expect(readStoredShape('{broken', 'object')).toBeNull();
        expect(readStoredShape([], 'object')).toBeNull();
        expect(readStoredShape({}, 'array')).toBeNull();
        expect(readStoredShape(7, 'array')).toBeNull();
    });
});

describe('createOwedEdits', () => {
    it('folds an edit into what another tab stored meanwhile', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const save = listSave(owed, ['a']);
        expect(save.fold(['b'])).toEqual(['b', 'a']);
    });

    it('keeps edit A owed when its write is refused, and carries it with edit B', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const first = listSave(owed, ['a']);
        first.fold(['x']);
        owed.note('b', true);
        const second = listSave(owed, ['a', 'b']);
        expect(second.fold(['x'])).toEqual(['x', 'a', 'b']);
        second.onLanded();
        expect(owed.size).toBe(0);
    });

    it('does not let an older write landing clear a newer edit to the same key', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const first = listSave(owed, ['a']);
        owed.note('a', false);
        owed.note('a', true);
        const third = listSave(owed, ['a']);
        first.fold([]);
        first.onLanded();
        // The boolean is equal to the first edit's, but it is a newer edit and still owed
        expect(owed.has('a')).toBe(true);
        third.fold([]);
        expect(owed.has('a')).toBe(true);
        third.onLanded();
        expect(owed.has('a')).toBe(false);
    });

    it('lets writes land out of order without losing the newer edit', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const first = listSave(owed, ['a']);
        owed.note('b', true);
        const second = listSave(owed, ['a', 'b']);
        second.fold([]);
        second.onLanded();
        expect(owed.size).toBe(0);
        // The older write answers late; nothing owed is disturbed
        first.fold([]);
        first.onLanded();
        expect(owed.size).toBe(0);
    });

    it('keeps an edit owed when its fold ran but the transaction never committed', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        listSave(owed, ['a']).fold([]);
        expect(owed.has('a')).toBe(true);
    });

    it('a write folding after an earlier one landed its edit does not apply it again', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const first = listSave(owed, ['a']);
        owed.note('b', true);
        const second = listSave(owed, ['a', 'b']);
        first.fold([]);
        first.onLanded();
        // Another tab dropped `a` after it landed
        expect(second.fold(['x'])).toEqual(['x', 'b']);
    });

    it('an older write that folds after a newer one landed does not bring its edit back', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const pin = listSave(owed, ['a']);
        owed.note('a', false);
        const unpin = listSave(owed, []);
        unpin.fold(['x']);
        unpin.onLanded();
        expect(pin.fold(['x'])).toEqual(['x']);
    });

    it('an older edit is still applied while the newer one to the same id has not landed', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const first = listSave(owed, ['a']);
        owed.note('a', false);
        expect(first.fold(['x'])).toEqual(['x', 'a']);
    });

    it('an edit some other write made is no longer owed, a newer one to the id still is', () => {
        const owed = createOwedEdits();
        const done = owed.note('a', false);
        const save = listSave(owed, []);
        owed.note('b', false);
        done();
        expect(owed.entries()).toEqual([['b', false]]);
        expect(save.fold(['a'])).toEqual(['a']);
    });

    it('adds then removes before landing: the removal is what goes out', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        owed.note('a', false);
        expect(listSave(owed, []).fold(['a', 'b'])).toEqual(['b']);
    });

    it('a clear followed by an add folds only the add, over whatever is stored', () => {
        const owed = createOwedEdits();
        owed.note('a', false);
        owed.note('b', false);
        owed.clear();
        owed.note('c', true);
        expect(listSave(owed, ['c']).fold(['a', 'x'])).toEqual(['a', 'x', 'c']);
    });

    it('sends the whole copy when the stored value is missing, malformed or the wrong shape', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        const whole = ['a', 'z'];
        for (const stored of [undefined, null, '{oops', { not: 'a list' }, 5]) {
            expect(listSave(owed, whole).fold(stored)).toBe(whole);
        }
    });

    it('folds into a stored JSON string', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        expect(listSave(owed, ['a']).fold('["b"]')).toEqual(['b', 'a']);
    });

    it('reads a whole given as a function when the fold runs', () => {
        const owed = createOwedEdits();
        owed.note('a', true);
        let copy = ['a'];
        const save = owed.take({ shape: 'array', whole: () => copy, apply: foldWantedList });
        copy = ['a', 'later'];
        expect(save.fold(undefined)).toEqual(['a', 'later']);
    });

    it('folds a map and leaves the stored value unmutated', () => {
        const owed = createOwedEdits();
        owed.note('x', { n: 1 });
        owed.note('gone', null);
        const stored = { gone: { n: 9 }, other: { n: 2 } };
        const save = owed.take({
            shape: 'object',
            whole: {},
            apply: (held, edits) => {
                const next = { ...held };
                for (const [id, change] of edits) {
                    if (change) next[id] = change;
                    else delete next[id];
                }
                return next;
            },
        });
        expect(save.fold(stored)).toEqual({ x: { n: 1 }, other: { n: 2 } });
        expect(stored).toEqual({ gone: { n: 9 }, other: { n: 2 } });
    });

    it('lists owed edits oldest first, an edit renoted moving to the end', () => {
        const owed = createOwedEdits();
        owed.note('a', 1);
        owed.note('b', 2);
        owed.note('a', 3);
        expect(owed.entries()).toEqual([
            ['b', 2],
            ['a', 3],
        ]);
        expect(owed.get('a')).toBe(3);
    });
});

describe('a plain write with no fold', () => {
    it('lands only the choice it carried', () => {
        const owed = createOwedEdits();
        owed.note('baseline', 'run-1');
        const first = owed.take();
        expect(first.edits.get('baseline')).toBe('run-1');
        owed.note('baseline', 'run-1');
        first.onLanded();
        // The same value chosen again is a newer choice: still owed
        expect(owed.has('baseline')).toBe(true);
        const second = owed.take();
        second.onLanded();
        expect(owed.has('baseline')).toBe(false);
    });
});

describe('createOwedScopes', () => {
    it('keeps a scope that was left owed for when it returns', () => {
        const scopes = createOwedScopes();
        scopes.for('char-a').note('a', true);
        scopes.for('char-b').note('b', true);
        expect(scopes.for('char-a').has('a')).toBe(true);
        expect(scopes.for('char-a').has('b')).toBe(false);
        scopes.drop('char-a');
        expect(scopes.for('char-a').has('a')).toBe(false);
        scopes.clear();
        expect(scopes.for('char-b').size).toBe(0);
    });

    it('a write for one scope landing does not settle another scope', () => {
        const scopes = createOwedScopes();
        scopes.for('a').note('x', true);
        scopes.for('b').note('x', true);
        const save = listSave(scopes.for('a'), ['x']);
        save.fold([]);
        save.onLanded();
        expect(scopes.for('a').size).toBe(0);
        expect(scopes.for('b').size).toBe(1);
    });
});
