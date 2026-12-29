import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import githubOnlyFiles from '../vitest.github-only.js';
import { testsFor } from './pr-tests.mjs';

const [NOISE] = githubOnlyFiles; // labyrinth-run-sim.noise.test.js
const FILES = {
    'src/a.test.js': "import { a } from './a.js';",
    'src/a.topic.test.js': '',
    'src/ab.test.js': '',
    'src/deep/uses-far.test.js': "import { far } from '../far.js';",
    'src/deep/mocks-far.test.js': "vi.mock('../far.js');",
    'src/deep/loads-far.test.js': "const far = await import('../far.js');",
    'src/tree.test.js': 'const all = readdirSync(root, { recursive: true });',
    'src/glob.test.js': "const all = import.meta.glob('./**/*.js');",
    'scripts/tool.test.js': '',
    'src/features/combat/labyrinth-run-sim.test.js': '',
    [NOISE]: '',
    ...Object.fromEntries(
        Array.from({ length: 23 }, (_, i) => [
            `src/many/m${String(i).padStart(2, '0')}.test.js`,
            "import '../wide.js';",
        ])
    ),
};
const TESTS = Object.keys(FILES);
const TREE = ['src/glob.test.js', 'src/tree.test.js'];

let root;
beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-tests-'));
    for (const [file, text] of Object.entries(FILES)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('testsFor', () => {
    it.each([
        ['a module with tests of its own', ['src/a.js'], ['src/a.test.js', 'src/a.topic.test.js', ...TREE]],
        [
            'a module without: the tests that import it',
            ['src/far.js'],
            ['src/deep/loads-far.test.js', 'src/deep/uses-far.test.js', ...TREE],
        ],
        ['a shell script', ['scripts/tool.sh'], ['scripts/tool.test.js', ...TREE]],
        ['a changed test alone', ['src/ab.test.js'], ['src/ab.test.js', ...TREE]],
        ['a module nothing tests', ['src/lonely.js'], TREE],
        ['only documents', ['README.md', 'package.json'], []],
        ['nothing', [], []],
        [
            'a GitHub-only file, changed or named after the module',
            ['src/features/combat/labyrinth-run-sim.js', NOISE],
            ['src/features/combat/labyrinth-run-sim.test.js', ...TREE],
        ],
    ])('%s', (_, changed, expected) => {
        expect(testsFor(changed, TESTS, root).run).toEqual([...expected].sort());
    });

    it('stops at 20 importers, and says so', () => {
        const { run, notes } = testsFor(['src/wide.js'], TESTS, root);
        expect(run.filter((test) => test.startsWith('src/many/'))).toHaveLength(20);
        expect(notes).toEqual(['src/wide.js: 20 of the 23 tests that import it run here']);
    });
});
