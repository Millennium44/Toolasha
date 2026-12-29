#!/usr/bin/env node
/**
 * The test files open-pr.sh runs for a change, on a PC that is also running the game. The PR's own CI runs every test.
 *
 *   git diff --name-only --diff-filter=d origin/main...HEAD | node scripts/pr-tests.mjs
 *
 * Reads the changed paths on stdin, prints one test file a line:
 *  - the changed test files
 *  - the tests named after a changed module: `<module>.test.js` and `<module>.*.test.js` beside it
 *  - for a changed module without such a test, the tests that import it directly, at most 20 for each module
 *  - when anything under src/ or scripts/ changed, every test that scans the source tree, since those answer for files
 *    they never import
 * The GitHub-only files (vitest.github-only.js) are left out.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import githubOnlyFiles from '../vitest.github-only.js';
import { importsOf } from './github-only.mjs';

const MOST_IMPORTERS = 20;
const isTest = (file) => file.endsWith('.test.js');
const SCANS_THE_TREE = /\b(?:readdirSync|globSync)\s*\(|\bimport\.meta\.glob\b|['"]ls-files['"]/;

/**
 * @param {string[]} changed - Changed paths from the root, with `/`
 * @param {string[]} tests - Every test file, the same way
 * @param {string} root - The checkout
 * @returns {{run: string[], notes: string[]}} The tests to run, and what was cut
 */
export function testsFor(changed, tests, root) {
    const files = changed.filter((file) => /^(src|scripts)\//.test(file));
    const run = new Set(files.filter(isTest));
    const notes = [];
    for (const file of files.filter((name) => !isTest(name))) {
        const extension = posix.extname(file);
        const stem = extension ? file.slice(0, -extension.length) : file;
        const named = tests.filter((test) => test.startsWith(`${stem}.`));
        if (named.length > 0) {
            named.forEach((test) => run.add(test));
            continue;
        }
        const target = resolve(root, file);
        const importers = tests.filter((test) => importsOf(join(root, test)).includes(target));
        importers.slice(0, MOST_IMPORTERS).forEach((test) => run.add(test));
        if (importers.length > MOST_IMPORTERS) {
            notes.push(`${file}: ${MOST_IMPORTERS} of the ${importers.length} tests that import it run here`);
        }
    }
    if (files.length > 0) {
        for (const test of tests) {
            if (SCANS_THE_TREE.test(readFileSync(join(root, test), 'utf8'))) run.add(test);
        }
    }
    const left = [...run].filter((test) => githubOnlyFiles.includes(test));
    left.forEach((test) => run.delete(test));
    if (left.length > 0) notes.push(`left to GitHub: ${left.sort().join(', ')}`);
    return { run: [...run].sort(), notes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const lines = (text) => text.split(/\r?\n/).filter(Boolean);
    const changed = lines(readFileSync(0, 'utf8'));
    const tests = lines(execFileSync('git', ['ls-files', '*.test.js'], { encoding: 'utf8' }));
    const { run, notes } = testsFor(changed, tests, process.cwd());
    notes.forEach((note) => console.error(`[pr-tests] ${note}`));
    if (run.length > 0) console.log(run.join('\n'));
}
