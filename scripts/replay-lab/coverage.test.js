/** The coverage lines, on a made-up tree only: nothing here reads the repo's own src */
import { describe, expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { coverage, missingLoginFields, panelFiles, readSources } from './coverage.mjs';

const sources = new Map([
    ['src/features/a/list.js', 'createPanel({})'],
    ['src/features/a/list-row.js', 'const x = Z_MODAL;'],
    ['src/features/a/tile.js', 'style = "position: fixed"'],
    ['src/features/b/drawn.js', 'makeDraggable(el)'],
    [
        'src/features/b/plain.js',
        'characterData?.guild; characterData.newThing; characterData._isCharacterSwitch; characterData.wearableItemMap',
    ],
    ['src/core/shell.js', 'createPanel({})'],
]);
const page = (file, extra = {}) => ({ file, letters: 40, ...extra });

describe('panel coverage', () => {
    test('counts panel files under features only', () => {
        expect(panelFiles(sources)).toEqual(['a/list-row.js', 'a/list.js', 'a/tile.js', 'b/drawn.js']);
    });

    test('takes a scene, a page or a reason, and names the rest', () => {
        const result = coverage({
            sources,
            scenes: [{ id: 's', panels: ['b/drawn.js'] }, { id: 'no-panels' }],
            pages: [page('src/features/a/list.phone.test.js')],
            reasons: { 'a/tile.js': 'drawn by the game', 'a/gone.js': 'old', 'a/list-row.js': ' ' },
        });
        expect(result.summary).toBe('checked 2 of 4 panels');
        expect(result.checked).toEqual([
            { panel: 'a/list.js', by: ['page'] },
            { panel: 'b/drawn.js', by: ['scene'] },
        ]);
        expect(result.excused).toEqual([{ panel: 'a/tile.js', reason: 'drawn by the game' }]);
        // `list.phone.test.js` is list's, not list-row's, and a blank reason is no reason
        expect(result.unchecked).toEqual(['a/list-row.js']);
        expect(result.staleReasons).toEqual(['a/gone.js']);
    });

    test('an empty or broken page covers nothing', () => {
        const pages = [
            page('src/features/a/list.test.js', { letters: 0 }),
            page('src/features/b/drawn.test.js', { error: 'x' }),
        ];
        expect(coverage({ sources, pages }).checked).toEqual([]);
    });

    test('a page under the asked minimum of text covers nothing', () => {
        const pages = [page('src/features/a/list.test.js')];
        expect(coverage({ sources, pages, minLetters: 40 }).checked).toHaveLength(1);
        expect(coverage({ sources, pages, minLetters: 41 }).checked).toEqual([]);
    });

    test('with no panels at all says so', () => {
        expect(coverage({ sources: new Map() }).summary).toBe('checked 0 of 0 panels');
    });
});

describe('login fields', () => {
    test('names what is read and not built, without the ones a login never has', () => {
        expect(missingLoginFields(sources, { guild: null })).toEqual(['newThing']);
        expect(coverage({ sources, login: { guild: 1, newThing: 1 } }).missingFields).toEqual([]);
        expect(coverage({ sources }).missingFields).toEqual([]);
    });
});

describe('readSources', () => {
    test('reads every non-test js file under src', () => {
        const root = mkdtempSync(join(tmpdir(), 'replay-coverage-'));
        try {
            mkdirSync(join(root, 'src/features/a'), { recursive: true });
            writeFileSync(join(root, 'src/features/a/x.js'), 'x');
            writeFileSync(join(root, 'src/features/a/x.test.js'), 'x');
            writeFileSync(join(root, 'src/features/a/x.css'), 'x');
            expect([...readSources(root)]).toEqual([['src/features/a/x.js', 'x']]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
