import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const LIB = resolve(import.meta.dirname, 'gates-lib.sh').replace(/\\/g, '/');

const sh = (script, cwd) => spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd });

// Each step waits for the one before it to be seen, never a fixed second: a loaded machine takes longer
const UNTIL_OK = 'until_ok() { for _ in $(seq 1 400); do eval "$1" && return 0; sleep 0.1; done; return 1; };';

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

describe('gates_crashed', { timeout: 60_000 }, () => {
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

/** Whether `gates_only_timeouts <log>` holds for a log with this text. */
function onlyTimeouts(text) {
    const dir = mkdtempSync(join(tmpdir(), 'gates-lib-'));
    try {
        const log = join(dir, 'log.txt').replace(/\\/g, '/');
        writeFileSync(log, text);
        return sh(`. "${LIB}"; gates_only_timeouts "${log}"`).status === 0;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('gates_only_timeouts', { timeout: 60_000 }, () => {
    const TEST =
        ' FAIL  |threads| src/a.test.js > a > b\nTestTimeoutError: Test timed out in 30000ms.\nIf this is a long';
    const HOOK = ' FAIL  |threads| scripts/b.test.js > b\nHookTimeoutError: Hook timed out in 30000ms.\n';
    const WRONG = ' FAIL  |forks| src/c.test.js > c\nAssertionError: expected 1 to be 2\n';

    it('holds for tests and hooks out of time, also when several tests share one error', () => {
        expect(onlyTimeouts(`${TEST}\n\n${HOOK}`)).toBe(true);
        expect(
            onlyTimeouts(` FAIL  src/a.test.js > one\n FAIL  src/a.test.js > two\nError: Hook timed out in 10000ms.\n`)
        ).toBe(true);
    });

    it('does not hold when anything else failed too, or nothing was reported', () => {
        expect(onlyTimeouts(`${TEST}\n\n${WRONG}`)).toBe(false);
        expect(onlyTimeouts(`${WRONG}\n\n${HOOK}`)).toBe(false);
        expect(onlyTimeouts(`${TEST}\n\nUnhandled Errors\nTypeError: x is not a function\n`)).toBe(false);
        expect(onlyTimeouts('')).toBe(false);
    });

    it('does not hold for a wrong value that quotes a timeout', () => {
        expect(
            onlyTimeouts(" FAIL  src/a.test.js > a\nAssertionError: expected 'Test timed out in 5000ms' to be ''\n")
        ).toBe(false);
    });
});

describe('gates_write_stamp', { timeout: 60_000 }, () => {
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

    it('keeps a quick pass apart from a full one', () => {
        const { dir, run } = repo();
        try {
            const sha = run('git rev-parse HEAD').stdout.trim();
            run(`. "${LIB}"; gates_write_stamp quick`);
            expect(existsSync(join(dir, '.git', 'quick-passed', sha))).toBe(true);
            expect(existsSync(join(dir, '.git', 'gates-passed'))).toBe(false);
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

describe('origin_repo', { timeout: 60_000 }, () => {
    it('reads owner/name from every spelling of the origin address', () => {
        const dir = mkdtempSync(join(tmpdir(), 'origin-repo-')).replace(/\\/g, '/');
        try {
            sh(
                'git init -q && git remote add origin x && git remote add upstream https://github.com/Up/stream.git',
                dir
            );
            for (const url of [
                'https://github.com/Own/Repo.git',
                'https://github.com/Own/Repo',
                'https://github.com/Own/Repo/',
                'git@github.com:Own/Repo.git',
            ]) {
                const r = sh(`git remote set-url origin ${url}; . "${LIB}"; origin_repo`, dir);
                expect(r.stdout.trim(), url).toBe('Own/Repo');
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('integ_lock_acquire / integ_lock_release', { timeout: 60_000 }, () => {
    function repo() {
        const dir = mkdtempSync(join(tmpdir(), 'integ-lock-')).replace(/\\/g, '/');
        sh('git init -q', dir);
        const lock = join(dir, '.git', 'integ-lock');
        return { dir, lock, run: (cmd) => sh(`. "${LIB}"; ${cmd}`, dir) };
    }

    it('takes a free lock naming the job, and releases it', () => {
        const { dir, lock, run } = repo();
        try {
            const r = run(
                'integ_lock_acquire "gate-branch feat/x" 0 && cat "$INTEG_LOCK_DIR/holder"; integ_lock_release'
            );
            expect(r.status).toBe(0);
            expect(r.stdout).toMatch(/^\d+ \d+ gate-branch feat\/x$/m);
            expect(existsSync(lock)).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('refuses while a live job holds it, naming the holder, and leaves its lock alone', () => {
        const { dir, lock, run } = repo();
        try {
            const r = run(
                `${UNTIL_OK} D="$(git rev-parse --git-dir)"; ` +
                    `( integ_lock_acquire "land-stack 12 13" 0 && until_ok 'test -e "$D/done"' ) & ` +
                    `until_ok 'test -s "$D/integ-lock/holder"'; ` +
                    'INTEG_LOCK_POLL=1 integ_lock_acquire other 1; echo "rc=$?"; integ_lock_release; ls "$INTEG_LOCK_DIR"; ' +
                    'ls "$(dirname "$INTEG_LOCK_DIR")/integ-queue"; touch "$D/done"; wait'
            );
            expect(r.stdout).toContain('rc=1');
            expect(r.stderr).toContain('land-stack 12 13');
            expect(r.stdout).toContain('holder');
            expect(r.stdout).not.toMatch(/^\d+-\d+$/m);
            expect(existsSync(lock)).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('waits for a holder that finishes, then takes the lock', () => {
        const { dir, run } = repo();
        try {
            const r = run(
                `${UNTIL_OK} D="$(git rev-parse --git-dir)"; ` +
                    `( integ_lock_acquire first 0 && until_ok 'grep -q waiting "$D/waits.txt" 2>/dev/null'; ` +
                    `integ_lock_release ) & until_ok 'test -s "$D/integ-lock/holder"'; ` +
                    'INTEG_LOCK_POLL=1 integ_lock_acquire second 2>"$D/waits.txt"; echo "rc=$?"; ' +
                    'cat "$INTEG_LOCK_DIR/holder"; wait; cat "$D/waits.txt" >&2'
            );
            expect(r.stdout).toContain('rc=0');
            expect(r.stdout).toMatch(/ second$/m);
            expect(r.stderr).toContain('waiting');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('takes over a lock whose process is gone, or that is over 4 hours old', () => {
        const { dir, lock, run } = repo();
        try {
            sh(`mkdir -p .git/integ-lock && echo "999999 $(date +%s) dead-job" > .git/integ-lock/holder`, dir);
            let r = run('integ_lock_acquire fresh 0; echo "rc=$?"');
            expect(r.stdout).toContain('rc=0');
            expect(r.stderr).toContain('stale');
            expect(readFileSync(join(lock, 'holder'), 'utf8')).toMatch(/ fresh\n$/);

            r = run(
                'sleep 4 & p=$!; echo "$p $(($(date +%s) - 20000)) old-job" > "$(git rev-parse --git-dir)/integ-lock/holder"; ' +
                    'integ_lock_acquire newer 0; echo "rc=$?"; kill $p'
            );
            expect(r.stdout).toContain('rc=0');
            expect(r.stderr).toContain('old-job');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('serves waiters first come, first served, and drops a ticket whose process is gone', () => {
        const { dir, run } = repo();
        try {
            sh('mkdir -p .git/integ-queue && echo ghost > .git/integ-queue/0000000000000000001-999999', dir);
            const log = '"$(git rev-parse --git-dir)/order.txt"';
            const err = '"$(git rev-parse --git-dir)/waits.txt"';
            const r = run(
                'export INTEG_LOCK_POLL=1; Q="$(git rev-parse --git-dir)/integ-queue"; ' +
                    `${UNTIL_OK} ` +
                    `( integ_lock_acquire holder 2>>${err} && echo holder >> ${log} && ` +
                    `until_ok 'grep -q "place 2 in line" ${err}'; integ_lock_release ) & ` +
                    `until_ok 'grep -q holder ${log} 2>/dev/null'; ` +
                    `( integ_lock_acquire first 2>>${err} && echo first >> ${log} && sleep 1; integ_lock_release ) & ` +
                    `until_ok 'grep -q "place 1 in line" ${err}'; ` +
                    `( integ_lock_acquire second 2>>${err} && echo second >> ${log}; integ_lock_release ) & ` +
                    `wait; cat ${log}; cat ${err} >&2; ls "$Q" | wc -l`
            );
            expect(r.stdout.trim().split(/\s+/)).toEqual(['holder', 'first', 'second', '0']);
            expect(r.stderr).toContain('place 2 in line');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

/** Runs a shell body with the lib sourced in a scratch dir, `$DIR` standing for it. */
function inScratch(body, env = '') {
    const dir = mkdtempSync(join(tmpdir(), 'gates-watch-')).replace(/\\/g, '/');
    try {
        return sh(`${env} . "${LIB}"; export DIR="${dir}"; ${body}`, dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('gates_run_watched', { timeout: 60_000 }, () => {
    const FAST = 'export GATES_SILENCE_SECONDS=2 GATES_WATCH_POLL=1;';

    it('kills a command that prints nothing, says so, and returns 124', () => {
        const r = inScratch(
            'gates_run_watched "$DIR/log" bash -c \'echo $$ >"$DIR/pid"; sleep 60\'; echo "status=$?"; ' +
                'cat "$DIR/log"; if kill -0 "$(cat "$DIR/pid")" 2>/dev/null; then echo alive; else echo gone; fi',
            FAST
        );
        expect(r.stdout).toContain('status=124');
        expect(r.stdout).toContain('vitest silent for 2 s, killed');
        expect(r.stdout).toContain('gone');
    });

    it('kills grandchildren too, not only direct children', () => {
        const r = inScratch(
            'gates_run_watched "$DIR/log" bash -c \'bash -c "echo \\$\\$ >\\"$DIR/gpid\\"; sleep 60" & wait\'; ' +
                'echo "status=$?"; sleep 1; if kill -0 "$(cat "$DIR/gpid")" 2>/dev/null; then echo gc-alive; ' +
                'kill -9 "$(cat "$DIR/gpid")"; else echo gc-gone; fi',
            FAST
        );
        expect(r.stdout).toContain('status=124');
        expect(r.stdout).toContain('gc-gone');
    });

    it('keeps a command alive while it keeps printing, and returns its own status', () => {
        const r = inScratch(
            'gates_run_watched "$DIR/log" bash -c \'echo "[heavy-queue] waiting"; for i in $(seq 1 20); do echo tick $i; sleep 0.2; done; exit 7\'; echo "status=$?"',
            // Four seconds of ticks against a limit of three: killed unless each line starts the clock again
            'export GATES_SILENCE_SECONDS=3 GATES_WATCH_POLL=0.1;'
        );
        // Of what goes to the log, only the wait for a turn is shown, once
        expect(r.stdout).toBe('[heavy-queue] waiting\nstatus=7\n');
    });

    it('a killed run is not retried as a crash, but a crash without a summary still is', () => {
        const r = inScratch(
            'echo "vitest silent for 10 min, killed" >"$DIR/l"; gates_crashed 124 "$DIR/l"; echo "k=$?"; ' +
                'echo "Native stack trace" >"$DIR/l"; gates_crashed 3 "$DIR/l"; echo "c=$?"'
        );
        expect(r.stdout).toContain('k=1');
        expect(r.stdout).toContain('c=0');
    });
});

describe('integ_pr_claimed', { timeout: 60_000 }, () => {
    /** A scratch repo with a live background process standing in for another land-stack run. */
    function claimed(setup, pr) {
        const dir = mkdtempSync(join(tmpdir(), 'integ-claim-')).replace(/\\/g, '/');
        try {
            sh('git init -q', dir);
            const r = sh(
                `. "${LIB}"; G="$(git rev-parse --git-dir)"; mkdir -p "$G/integ-queue"; sleep 5 & LIVE=$!; ` +
                    `${setup}; integ_pr_claimed ${pr}; echo "rc=$?"; kill $LIVE 2>/dev/null`,
                dir
            );
            return r.stdout;
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
    const HOLDER = 'mkdir "$G/integ-lock"; echo "$LIVE 1 land-stack 12 13" >"$G/integ-lock/holder"';

    it('names the live run holding the lock when the PR is in its list', () => {
        const out = claimed(HOLDER, 13);
        expect(out).toContain('land-stack 12 13');
        expect(out).toContain('rc=0');
    });

    it('does not mistake 1 or 3 for 12 or 13, nor claim a PR the run does not hold', () => {
        expect(claimed(HOLDER, 1)).toContain('rc=1');
        expect(claimed(HOLDER, 3)).toContain('rc=1');
        expect(claimed(HOLDER, 14)).toContain('rc=1');
    });

    it('finds a PR in a queued ticket, and ignores a gate-branch job or a dead process', () => {
        const queued = 'echo "land-stack 40" >"$G/integ-queue/1-$LIVE"';
        expect(claimed(queued, 40)).toContain('rc=0');
        expect(claimed('echo "gate-branch 40" >"$G/integ-queue/1-$LIVE"', 40)).toContain('rc=1');
        expect(claimed('echo "land-stack 40" >"$G/integ-queue/1-999999"', 40)).toContain('rc=1');
        expect(claimed('mkdir "$G/integ-lock"; echo "999999 1 land-stack 40" >"$G/integ-lock/holder"', 40)).toContain(
            'rc=1'
        );
    });
});

describe('live_check_require after main is merged in', { timeout: 120_000 }, () => {
    const NOTE = 'checked in the game: pressed it on the test server';

    const entry = (key) =>
        `        {\n            key: '${key}',\n            async: false,\n            liveStop: true,\n        },\n`;
    const registry = (...keys) => `const registry = [\n${keys.map(entry).join('')}];\n`;
    const BASE = ['k0', 'k1', 'k2'];
    const ADDED = ['k0', 'new', 'k1', 'k2'];
    // Entries far from the branch's block: enough to make git draw that block from another line
    const MORE = Array.from({ length: 8 }, (_, i) => `m${i}`);

    /** Runs `body` on a repo with main and a checked-out branch `pr` holding `files`, checked under `label`. */
    function withChecked(body, { files = { 'src/a.js': registry(...ADDED) }, label = 'PR #16' } = {}) {
        const dir = mkdtempSync(join(tmpdir(), 'gates-live-')).replace(/\\/g, '/');
        const run = (cmd) => sh(cmd, dir);
        const ok = (cmd) => {
            const r = run(cmd);
            if (r.status !== 0) throw new Error(`${cmd}\n${r.stdout}\n${r.stderr}`);
            return r.stdout.trim();
        };
        const commit = (changes) => {
            for (const [path, text] of Object.entries(changes)) {
                mkdirSync(dirname(join(dir, path)), { recursive: true });
                writeFileSync(join(dir, path), text);
            }
            ok('git add -A && git commit -q -m c');
        };
        try {
            ok('git init -q -b main && git config user.email t@t && git config user.name t');
            ok('git config core.autocrlf false && git config commit.gpgsign false');
            commit({ 'src/a.js': registry(...BASE), 'src/b.js': 'one\ntwo\nthree\n', 'CHANGELOG.md': '# Log\n' });
            ok('git switch -q -c pr');
            commit(files);
            const sha = ok('git rev-parse HEAD');
            const key = () => ok(`. "${LIB}"; live_check_key main pr`);
            const first = key();
            const record = (at, name = first) => {
                mkdirSync(join(dir, '.git/live-checked'), { recursive: true });
                writeFileSync(join(dir, '.git/live-checked', name), `2026-01-01T00:00:00Z ${label} ${at}\n${NOTE}\n`);
            };
            record(sha);
            const onMain = (changes) => {
                ok('git switch -q main');
                commit(changes);
                ok('git switch -q pr');
            };
            const require = () => run(`set -euo pipefail; . "${LIB}"; live_check_require "PR #16" main pr`);
            body({ ok, commit, onMain, record, require, key, first, sha });
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        }
    }

    const passes = (repo) => {
        const r = repo.require();
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain(`${NOTE} (checked at ${repo.sha.slice(0, 9)}; only main has come in since)`);
    };
    const refused = (repo) => {
        const r = repo.require();
        expect(r.stdout + r.stderr).toContain('no in-game check is recorded');
        expect(r.status).toBe(1);
    };

    /** main grows the same file elsewhere and is merged in; the branch's key moves although its code did not. */
    const slide = (repo) => {
        repo.onMain({ 'src/a.js': registry(...BASE, ...MORE) });
        repo.ok('git merge -q --no-edit main');
        expect(repo.key()).not.toBe(repo.first);
    };

    it('passes when git draws the same block differently after the merge', () => {
        withChecked((repo) => {
            slide(repo);
            passes(repo);
        });
    });

    it('passes when the merge conflicted in CHANGELOG.md only', () => {
        withChecked(
            (repo) => {
                repo.onMain({ 'src/a.js': registry(...BASE, ...MORE), 'CHANGELOG.md': '# Log\n\nmain\n' });
                expect(repo.ok('git merge -q --no-edit main >/dev/null 2>&1; echo $?')).toBe('1');
                repo.commit({ 'CHANGELOG.md': '# Log\n\nboth\n' });
                expect(repo.key()).not.toBe(repo.first);
                passes(repo);
            },
            { files: { 'src/a.js': registry(...ADDED), 'CHANGELOG.md': '# Log\n\nbranch\n' } }
        );
    });

    it('passes a branch rebased onto main instead of merged', () => {
        withChecked((repo) => {
            repo.onMain({ 'src/a.js': registry(...BASE, ...MORE) });
            repo.ok('git rebase -q main');
            expect(repo.key()).not.toBe(repo.first);
            passes(repo);
        });
    });

    it('refuses a one-line edit made after the check', () => {
        withChecked((repo) => {
            slide(repo);
            repo.commit({ 'src/b.js': 'one\nTWO\nthree\n' });
            refused(repo);
        });
    });

    it('refuses an edit slipped into the merge commit itself', () => {
        withChecked((repo) => {
            repo.onMain({ 'src/a.js': registry(...BASE, ...MORE) });
            repo.ok('git merge -q --no-commit --no-ff main');
            repo.commit({ 'src/b.js': 'one\nTWO\nthree\n' });
            refused(repo);
        });
    });

    it('refuses the same lines in another order', () => {
        withChecked((repo) => {
            slide(repo);
            const code = registry(...ADDED, ...MORE);
            const lines = "'new',\n            async: false,\n            liveStop: true,";
            const swapped = "'new',\n            liveStop: true,\n            async: false,";
            expect(code).toContain(lines);
            repo.commit({ 'src/a.js': code.replace(lines, swapped) });
            refused(repo);
        });
    });

    it('refuses a conflict in the code, even when the resolution equals the merged tree', () => {
        withChecked(
            (repo) => {
                // Changed on the branch, deleted on main: git's merged tree keeps the branch's file
                repo.ok('git switch -q main && git rm -q src/b.js && git commit -q -m gone && git switch -q pr');
                expect(repo.ok('git merge -q --no-edit main >/dev/null 2>&1; echo $?')).toBe('1');
                repo.ok('git add src/b.js && git commit -q --no-edit');
                refused(repo);
            },
            { files: { 'src/b.js': 'one\nbranch\nthree\n' } }
        );
    });

    it("does not use another PR's record", () => {
        withChecked(
            (repo) => {
                slide(repo);
                refused(repo);
            },
            { label: 'PR #169' }
        );
    });

    it('refuses when the recorded commit does not exist', () => {
        withChecked((repo) => {
            slide(repo);
            repo.record('f'.repeat(40));
            refused(repo);
        });
    });

    /** The branch is edited after its check in a way the key cannot see. */
    const sameKeyRefused = (path, before, after) => {
        withChecked(
            (repo) => {
                repo.commit({ [path]: after });
                expect(repo.key()).toBe(repo.first);
                refused(repo);
            },
            { files: { [path]: before } }
        );
    };

    it('refuses the same added line moved elsewhere in the file', () => {
        sameKeyRefused('src/b.js', 'one\nadded();\ntwo\nthree\n', 'one\ntwo\nthree\nadded();\n');
    });

    it('refuses a whitespace change inside a string', () => {
        sameKeyRefused('src/b.js', 'one\nsay("x y");\ntwo\nthree\n', 'one\nsay("xy");\ntwo\nthree\n');
    });

    it('refuses a whole block moved', () => {
        sameKeyRefused('src/a.js', registry(...ADDED), registry('k0', 'k1', 'new', 'k2'));
    });

    it("applies the same test to another PR's record with the same key", () => {
        withChecked(
            (repo) => {
                expect(repo.require().status).toBe(0);
                repo.commit({ 'src/a.js': registry('k0', 'k1', 'new', 'k2') });
                refused(repo);
            },
            { label: 'PR #169' }
        );
    });

    it('tries the earlier records when the one with the key no longer holds', () => {
        withChecked((repo) => {
            repo.commit({ 'src/a.js': registry('k0', 'k1', 'new', 'k2') });
            const moved = repo.ok('git rev-parse HEAD');
            repo.record(moved, '0'.repeat(40));
            const r = repo.require();
            expect(r.status, r.stdout + r.stderr).toBe(0);
            expect(r.stdout).toContain(`(checked at ${moved.slice(0, 9)};`);
        });
    });

    const passesByKey = (repo) => {
        expect(repo.key()).toBe(repo.first);
        const r = repo.require();
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout.trim()).toBe(`PR #16: ${NOTE}`);
    };

    it('passes main merged in with nothing else', () => {
        withChecked((repo) => {
            repo.onMain({ 'src/b.js': 'one\nmain\nthree\n' });
            repo.ok('git merge -q --no-edit main');
            passesByKey(repo);
        });
    });

    it('passes a rebased branch whose key did not move', () => {
        withChecked((repo) => {
            repo.onMain({ 'src/b.js': 'one\nmain\nthree\n' });
            repo.ok('git rebase -q main');
            passesByKey(repo);
        });
    });

    it('counts the key alone when the recorded commit is gone', () => {
        withChecked((repo) => {
            repo.record('f'.repeat(40));
            passesByKey(repo);
        });
    });
});
