#!/usr/bin/env node
/**
 * Warnings about the tests of a change: many of them, new files, real waits, slow ones. Never fails anything.
 *
 *   node scripts/test-warnings.mjs diff <base commit>       what HEAD adds since the base (fast-check.sh)
 *   node scripts/test-warnings.mjs slow <vitest json file>  what took long in a run (open-pr.sh)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const isTest = (file) => file.endsWith('.test.js');
const isSource = (file) => /^(?:src|scripts)\/.*\.(?:[cm]?js|sh)$/.test(file) && !file.includes('__fixtures__/');

/**
 * @param {{file: string, added: number, isNew: boolean, text: string}[]} changes - The changed files; text of tests
 * @param {string[]} before - The test files the base had
 * @returns {string[]}
 */
export function diffWarnings(changes, before) {
    const warnings = [];
    const lines = (files) => files.reduce((sum, { added }) => sum + added, 0);
    const tests = changes.filter(({ file }) => isTest(file));
    const testLines = lines(tests);
    const sourceLines = lines(changes.filter(({ file }) => isSource(file) && !isTest(file)));
    if (testLines >= 100 && testLines > 2 * sourceLines) {
        warnings.push(`${testLines} test lines added for ${sourceLines} source lines; keep the tests that find a bug`);
    }
    for (const { file, isNew, text } of tests) {
        if (isNew) {
            const module = file.replace(/(\/[^/.]+)\.[^/]*$/, '$1');
            const existing = before.find((other) => other.startsWith(`${module}.`));
            if (existing) warnings.push(`${file} is new, but its module has ${existing}; extend that one`);
        }
        const wait = text.includes('useFakeTimers') ? 0 : longestWait(text);
        if (wait > 50) warnings.push(`${file} really waits ${wait} ms; use fake timers`);
    }
    return warnings;
}

/** The longest sleep a test file awaits, in ms: `setTimeout(resolve, 200)`, `sleep(200)`, `wait(200)`. */
function longestWait(text) {
    const sleeps = [
        /\bPromise\s*\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*(?:\{\s*)?setTimeout\(\s*\1\s*,\s*([\d_]+)\s*\)/g,
        /\bawait\s+(sleep|wait|delay|setTimeout)\(\s*([\d_]+)\s*[,)]/g,
    ];
    const found = sleeps.flatMap((sleep) => [...text.matchAll(sleep)]);
    return Math.max(0, ...found.map((match) => Number(match[2].replaceAll('_', ''))));
}

/**
 * @param {Object} report - Vitest's JSON report
 * @param {string} root - The checkout
 * @returns {string[]}
 */
export function slowWarnings(report, root) {
    const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
    return report.testResults.flatMap(({ name, startTime, endTime, assertionResults }) => {
        const file = path.relative(root, name).replace(/\\/g, '/');
        const slow = assertionResults
            .filter(({ duration }) => duration > 2000)
            .map(({ fullName, duration }) => `slow test, ${seconds(duration)}: ${file} > ${fullName}`);
        return endTime - startTime > 10_000 ? [`slow file, ${seconds(endTime - startTime)}: ${file}`, ...slow] : slow;
    });
}

function changesSince(base) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
    const names = (...args) =>
        git(...args, '-z')
            .split('\0')
            .filter(Boolean);
    const added = new Set(names('diff', '--name-only', '--diff-filter=A', '--no-renames', base, 'HEAD'));
    const changes = names('diff', '--numstat', '--no-renames', '--diff-filter=d', base, 'HEAD').map((line) => {
        const [count, , file] = line.split('\t');
        const text = isTest(file) ? git('show', `HEAD:${file}`) : '';
        return { file, added: Number(count) || 0, isNew: added.has(file), text };
    });
    return diffWarnings(changes, names('ls-tree', '-r', '--name-only', base).filter(isTest));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [mode, what] = process.argv.slice(2);
    try {
        const found =
            mode === 'slow' ? slowWarnings(JSON.parse(readFileSync(what, 'utf8')), process.cwd()) : changesSince(what);
        found.forEach((line) => console.error(`[tests] warning: ${line}`));
    } catch (error) {
        console.error(`[tests] no warnings to give: ${error.message.split('\n')[0]}`);
    }
}
