import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { diffWarnings, slowWarnings } from './test-warnings.mjs';

const SCRIPT = resolve(import.meta.dirname, 'fast-check.sh').replace(/\\/g, '/');
const entries = (n, name) => Array.from({ length: n }, (_, i) => `### ${name} ${i}\n\nText.\n`).join('\n');

/** fast-check in a throwaway repo holding this changelog, on a commit that adds these files. */
function check(changelog, files = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'fast-check-'));
    const sh = (script) => spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd: dir });
    try {
        writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
        sh('git init -q -b main && git config user.email t@t && git config user.name t');
        sh('git add CHANGELOG.md && git commit -q -m "chore: base"');
        mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
        const stub = join(dir, 'node_modules/.bin/prettier');
        writeFileSync(stub, '#!/usr/bin/env bash\n');
        chmodSync(stub, 0o755);
        mkdirSync(join(dir, 'src'));
        for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
        for (const tool of ['eslint', 'vitest']) writeFileSync(join(dir, `node_modules/.bin/${tool}`), '#!/bin/sh\n');
        sh('chmod +x node_modules/.bin/*; git add src; git commit -q --allow-empty -m "chore: change"');
        return sh(`bash "${SCRIPT}" HEAD~1`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const changelog = (unreleased, shipped = '') =>
    `# Changelog\n\n## Unreleased — branch \`main\`\n\n${unreleased}\n<!-- shipped in 1.0.0 -->\n\n${shipped}`;

describe('fast-check.sh unreleased entry warning', { timeout: 60000 }, () => {
    it('is silent at 40 entries', () => {
        const result = check(changelog(entries(40, 'New'), entries(50, 'Old')));
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).not.toContain('warning');
    });

    it('warns at 41 without failing', () => {
        const result = check(changelog(entries(41, 'New')));
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain('41 unreleased entries');
        expect(result.stderr).toContain('existing entry');
    });

    it('counts nothing below a marker that sits right under the heading', () => {
        expect(check(changelog('', entries(60, 'Old'))).stderr).not.toContain('warning');
    });
});

describe('test-warnings.mjs', { timeout: 60000 }, () => {
    const change = (file, added = 1, text = '', isNew = false) => ({ file, added, text, isNew });
    const sleeping = (ms) => `await new Promise((done) => setTimeout(done, ${ms}));`;
    it.each([
        ['99 test lines for no source', [change('src/a.test.js', 99)], ''],
        ['twice the source lines', [change('src/a.test.js', 200), change('src/a.js', 100)], ''],
        ['over twice', [change('src/a.test.js', 201), change('src/a.js', 100)], '201 test lines added for 100'],
        ['fixtures are no source', [change('a.test.js', 100), change('src/__fixtures__/x.js', 999)], '100 test lines'],
        ['a second test file', [change('src/a.more.test.js', 1, '', true)], 'its module has src/a.test.js'],
        ['a first test file', [change('src/ab.test.js', 1, '', true)], ''],
        ['a sleep of 50 ms', [change('src/a.test.js', 1, sleeping(50))], ''],
        ['a longer one', [change('src/a.test.js', 1, sleeping(60))], 'really waits 60 ms'],
        ['a helper', [change('src/a.test.js', 1, 'await sleep(1_500);')], 'really waits 1500 ms'],
        ['with fake timers', [change('src/a.test.js', 1, `vi.useFakeTimers(); ${sleeping(900)}`)], ''],
        ['a timer nobody awaits', [change('src/a.test.js', 1, 'setTimeout(() => stop(), 900);')], ''],
    ])('%s', (_, changes, warning) => {
        const found = diffWarnings(changes, ['src/a.test.js']);
        expect(found).toHaveLength(warning ? 1 : 0);
        expect(found.join()).toContain(warning);
    });

    it('names tests over 2 s and files over 10 s', () => {
        const file = (name, ms, tests) => ({
            name: join('/repo', name),
            startTime: 5,
            endTime: 5 + ms,
            assertionResults: tests.map((duration) => ({ fullName: `t${duration}`, duration })),
        });
        const report = {
            testResults: [file('a.test.js', 10_001, [2001, 2000]), file('b.test.js', 9000, [1, undefined])],
        };
        expect(slowWarnings(report, '/repo')).toEqual([
            'slow file, 10.0 s: a.test.js',
            'slow test, 2.0 s: a.test.js > t2001',
        ]);
    });

    it('fast-check.sh gives them from the real diff and still passes', () => {
        const result = check(changelog(''), { 'src/a.test.js': '// line\n'.repeat(100) });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain('warning: 100 test lines added for 0 source lines');
    });
});
