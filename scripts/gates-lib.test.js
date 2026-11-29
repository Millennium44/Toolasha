import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const LIB = resolve(import.meta.dirname, 'gates-lib.sh').replace(/\\/g, '/');

const sh = (script, cwd) => spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd });

/** Exit status of `gates_crashed <status> <log>` for a log with this text. */
function crashed(status, text) {
    const dir = mkdtempSync(join(tmpdir(), 'gates-lib-'));
    try {
        const log = join(dir, 'log.txt').replace(/\\/g, '/');
        writeFileSync(log, text);
        return sh(`. "${LIB}"; gates_crashed ${status} "${log}"`).status === 0;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

const NATIVE_CRASH = [
    '#',
    '# Fatal error in , line 0',
    '# Check failed: node->IsInUse().',
    '#',
    '#FailureMessage Object: 0000000ABC',
    '----- Native stack trace -----',
    ' 1: node::Abort',
].join('\n');

describe('gates_crashed', () => {
    it('retries a V8 native crash that printed no summary (exit 3)', () => {
        expect(crashed(3, NATIVE_CRASH)).toBe(true);
    });

    it('retries exit 139 and a dead worker with no summary', () => {
        expect(crashed(139, 'nothing useful')).toBe(true);
        expect(crashed(1, 'Error: Worker exited unexpectedly')).toBe(true);
        expect(crashed(1, 'FATAL ERROR: Reached heap limit')).toBe(true);
    });

    it('keeps the real result of a run that printed a summary, even beside a crash message', () => {
        expect(crashed(1, ' FAIL  a.test.js\n Test Files  1 failed (9)\n      Tests  2 failed (40)\n')).toBe(false);
        expect(crashed(3, `${NATIVE_CRASH}\n Test Files  1 failed (9)\n`)).toBe(false);
        expect(crashed(139, ' Tests  40 passed (40)\n')).toBe(false);
    });

    it('does not retry a plain failure with no crash signature, or a success', () => {
        expect(crashed(1, 'AssertionError: expected 1 to be 2')).toBe(false);
        expect(crashed(0, NATIVE_CRASH)).toBe(false);
    });
});

describe('gates_write_stamp', () => {
    function repo() {
        const dir = mkdtempSync(join(tmpdir(), 'gates-stamp-')).replace(/\\/g, '/');
        const run = (cmd) => sh(cmd, dir);
        run('git init -q && git config user.email t@t && git config user.name t');
        writeFileSync(join(dir, 'a.txt'), 'one\n');
        run('git add a.txt && git commit -q -m init');
        return { dir, run };
    }

    it('writes a stamp named after HEAD on a clean tree', () => {
        const { dir, run } = repo();
        try {
            const sha = run('git rev-parse HEAD').stdout.trim();
            const result = run(`. "${LIB}"; gates_write_stamp`);
            expect(result.stdout).toContain(sha);
            const stamp = join(dir, '.git', 'gates-passed', sha);
            expect(existsSync(stamp)).toBe(true);
            expect(readFileSync(stamp, 'utf8')).toMatch(/^\d{4}-\d\d-\d\dT/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('writes none when a tracked file is modified, and says so', () => {
        const { dir, run } = repo();
        try {
            writeFileSync(join(dir, 'a.txt'), 'two\n');
            const result = run(`. "${LIB}"; gates_write_stamp`);
            expect(result.stdout).toContain('no pass stamp written');
            expect(existsSync(join(dir, '.git', 'gates-passed'))).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
