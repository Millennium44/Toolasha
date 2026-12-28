/** The proof's plain functions, on made-up text only: a change in `src` must never fail one of these */
import { describe, expect, test } from 'vitest';
import { applyEdits, BUGS, judge, LINE, verdict } from './mutations.js';
import { healthyRuns } from './prove.mjs';

describe('putting a bug back', () => {
    const edits = [
        { find: 'max-width: 90vw;', replace: '' },
        { find: 'gap: 4px', replace: 'gap: $& px' },
    ];

    test('changes the one place, and takes the new text as it is', () => {
        expect(applyEdits('a { max-width: 90vw; gap: 4px }', edits)).toBe('a {  gap: $& px }');
    });

    test.each([
        ['is not there', 'a { gap: 4px }', edits, 'found 0 times'],
        ['is there twice', 'max-width: 90vw; max-width: 90vw; gap: 4px', edits, 'found 2 times'],
        ['is empty', 'text', [{ find: '', replace: 'x' }], 'found 0 times'],
        ['would change nothing', 'text', [{ find: 'text', replace: 'text' }], 'changes nothing'],
        [
            'has gone with the edit before it',
            'one two',
            [
                { find: 'one two', replace: '' },
                { find: 'two', replace: '' },
            ],
            'found 0',
        ],
        ['no edit at all', 'text', [], 'without an edit'],
    ])('stops when the text %s', (_, source, given, word) => {
        expect(() => applyEdits(source, given)).toThrow(word);
    });
});

describe('the ten bugs', () => {
    test('ten, numbered, each with what it takes to run and to judge it', () => {
        expect(BUGS.map((bug) => bug.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        for (const bug of BUGS) {
            expect(bug.edits.length, bug.commit).toBeGreaterThan(0);
            expect(bug.folders.length, bug.commit).toBeGreaterThan(0);
            expect(bug.views.length, bug.commit).toBeGreaterThan(0);
            expect(bug.why, bug.commit).toBeTruthy();
        }
    });

    test('the healthy build is drawn in every folder and view a bug is judged in, each once', () => {
        const drawn = healthyRuns(BUGS).flatMap(({ folders, views }) =>
            folders.flatMap((folder) => views.map((view) => `${folder} ${view}`))
        );
        const asked = BUGS.flatMap((bug) => bug.folders.flatMap((f) => bug.views.map((view) => `${f} ${view}`)));
        expect([...drawn].sort()).toEqual([...new Set(asked)].sort());
    });
});

describe('judging a run', () => {
    const bug = { views: ['phone'], on: (row) => row.path === '#thing' };
    const flag = (path, places, uncompared = []) => ({
        row: { scene: 'a/one', check: 'C1', side: 'x', path, text: 'words', by: 9 },
        places,
        uncompared,
    });
    const result = (...fresh) => ({ flags: { fresh }, changed: [], failures: [] });

    test('a new flag on the thing, in a view the plan names, is a catch', () => {
        const seen = judge(bug, result(flag('#thing', ['chrome/phone', 'chrome/desktop'])));
        expect(seen.caught).toBe(true);
        expect(seen.by[0].places).toEqual(['chrome/phone']);
        expect(seen.company).toEqual([]);
    });

    test.each([
        ['on something else', flag('#other', ['chrome/phone'])],
        ['in another view', flag('#thing', ['chrome/desktop'])],
        ['where the healthy build was not measured', flag('#thing', ['chrome/phone'], ['chrome/phone'])],
    ])('a new flag %s is not, and is counted beside it', (_, fresh) => {
        const seen = judge(bug, result(fresh));
        expect(seen.caught).toBe(false);
        expect(seen.company).toHaveLength(1);
    });

    test('nothing new is a miss that says which pictures did change, and what failed', () => {
        const seen = judge(bug, {
            flags: { fresh: [] },
            changed: [
                { scene: 'a/one', place: 'chrome/phone', phase: 'open' },
                { scene: 'a/one', place: 'firefox/phone', phase: 'reopen' },
                { scene: 'a/two', place: 'chrome/desktop', phase: 'open' },
            ],
            failures: [
                { scene: 'a/three', where: 'chrome phone, before, open', reason: 'late' },
                { scene: 'a/three', where: 'chrome phone, after, open', reason: 'late' },
            ],
        });
        expect(seen).toMatchObject({ caught: false, by: [], company: [], drew: ['a/one'] });
        expect(seen.failed).toHaveLength(1);
    });
});

describe('the line', () => {
    const good = { caught: LINE.catches, sceneViews: 40, unexplained: 2, sameTwice: true };

    test('is met on the edge', () => expect(verdict(good).pass).toBe(true));

    test.each([
        ['one catch short', { caught: LINE.catches - 1 }],
        ['one flag too many', { unexplained: 3 }],
        ['other flags the second time', { sameTwice: false }],
        ['nothing drawn', { sceneViews: 0, unexplained: 0 }],
    ])('is not met with %s', (_, wrong) => expect(verdict({ ...good, ...wrong }).pass).toBe(false));
});
