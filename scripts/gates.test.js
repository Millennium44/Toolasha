import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { failedJobs, isFullRun, knownRuns, passedRuns, verdict } from './github-runs.mjs';

const SCRIPTS = resolve(import.meta.dirname);
const SHA = 'a'.repeat(40);

// GitHub's own field names and values, read from its answers for this repository on 2026-12-29
const run = (over = {}) => ({
    id: 2,
    event: 'push',
    path: '.github/workflows/ci.yml',
    head_sha: SHA,
    head_branch: `gate/${SHA}`,
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://example.invalid/runs/2',
    ...over,
});
const runs = (...list) => ({ total_count: list.length, workflow_runs: list });
const job = (name, conclusion = 'success', id = 7) => ({ id, name, status: 'completed', conclusion });
const jobs = (...list) => ({ total_count: list.length, jobs: list });
const FULL = jobs(job('lint'), job('build'), job('test (1)'), job('test (2)'), job('lint-and-build'));
const GOING = { status: 'in_progress', conclusion: null };

describe('what counts as a pass', () => {
    it.each([
        ['success', {}, 'passed'],
        ['failure', { conclusion: 'failure' }, 'failed'],
        ['startup_failure', { conclusion: 'startup_failure' }, 'failed'],
        ['a conclusion nobody has seen', { conclusion: 'new' }, 'failed'],
        ['no conclusion', { conclusion: null }, 'failed'],
        ['cancelled', { conclusion: 'cancelled' }, 'unusable'],
        ['skipped, as for a release commit', { conclusion: 'skipped' }, 'unusable'],
        ['timed_out', { conclusion: 'timed_out' }, 'unusable'],
        ['still going', GOING, 'running'],
        ['success before the end', { status: 'in_progress' }, 'running'],
        ['another commit', { head_sha: 'b'.repeat(40) }, 'none'],
        ['another branch', { head_branch: 'main' }, 'none'],
        ['a pull request, which tests a merge', { event: 'pull_request' }, 'none'],
        ['another workflow', { path: '.github/workflows/release.yml' }, 'none'],
        ['a run from before the push', { id: 1 }, 'none'],
    ])('%s', (_, over, state) => {
        expect(verdict(runs(run(over)), SHA, [1]).state).toBe(state);
    });

    it('takes the newest run of the branch, never an older success', () => {
        expect(verdict(runs(run({ id: 2 }), run({ id: 3, conclusion: 'failure' })), SHA).state).toBe('failed');
    });

    it('counts an earlier push run of the same commit on any branch, and no other', () => {
        const list = runs(
            run({ id: 1, head_branch: 'main' }),
            run({ id: 2, event: 'pull_request' }),
            run({ id: 3, conclusion: 'failure' }),
            run({ id: 4, ...GOING })
        );
        expect(passedRuns(list, SHA)).toEqual([1]);
        expect(knownRuns(list, SHA, false)).toEqual([4, 3, 1]);
        expect(knownRuns(list, SHA, true)).toEqual([3, 1]);
    });

    it.each([
        ['every job', FULL, true],
        ['no test job', jobs(job('lint'), job('lint-and-build')), false],
        ['a skipped test job', jobs(job('lint'), job('test', 'skipped')), false],
        ['only the first page of jobs', { ...FULL, total_count: 6 }, false],
        ['no job', jobs(), false],
    ])('a successful run with %s', (_, list, full) => {
        expect(isFullRun(list)).toBe(full);
    });

    it('names the jobs that failed, without the one that repeats it', () => {
        const list = jobs(job('lint'), job('test (2)', 'failure'), job('lint-and-build', 'failure'));
        expect(failedJobs(list).map(({ name }) => name)).toEqual(['test (2)']);
    });

    it('never reads an error answer as "no run"', () => {
        expect(() => verdict({ message: 'Not Found' }, SHA)).toThrow('not a list of runs');
    });
});

// gates.sh runs for real below, against a local bare origin. gh, npx and Vitest are stubs; the build checks are empty.
let top;
let repo;
let sha;

const sh = (cmd, env = {}) =>
    spawnSync('bash', ['-c', cmd], { encoding: 'utf8', cwd: repo, env: { ...process.env, ...env } });
function ok(cmd) {
    const r = sh(cmd);
    if (r.status !== 0) throw new Error(`${cmd}\n${r.stdout}\n${r.stderr}`);
    return r.stdout.trim();
}
function write(path, text) {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    writeFileSync(join(top, path), text);
}
const read = (path) => (existsSync(join(top, path)) ? readFileSync(join(top, path), 'utf8') : '');
const onOrigin = () => ok('git ls-remote origin "refs/heads/gate/*"');
const stamped = () => existsSync(join(repo, '.git/gates-passed', sha));

/** What GitHub answers: `before` until the temporary branch has been on origin, `after` as well from then on. */
function github({ before = [], after = [], list = FULL, log = '' }) {
    const mine = (r) => ({ ...r, head_sha: sha, head_branch: r.head_branch === 'main' ? 'main' : `gate/${sha}` });
    write('gh/before.json', JSON.stringify(runs(...before.map(mine))));
    write('gh/after.json', JSON.stringify(runs(...[...before, ...after].map(mine))));
    write('gh/jobs.json', JSON.stringify(list));
    write('gh/log.txt', log);
}

const START = 'PATH="$(cd ../bin && pwd):$PATH" bash scripts/gates.sh';
const FAST = { CI: '', GATES_TESTS: '', GATES_GITHUB_POLL: '0.05', GATES_WATCH_POLL: '0.05' };
const gates = (env = {}) => sh(START, { ...FAST, ...env });

describe('gates.sh', { timeout: 120_000 }, () => {
    beforeEach(() => {
        top = mkdtempSync(join(tmpdir(), 'gates-')).replace(/\\/g, '/');
        repo = `${top}/repo`;
        mkdirSync(repo);
        for (const name of [
            'gates.sh',
            'gates-lib.sh',
            'gates-side.sh',
            'github-suite.sh',
            'github-runs.mjs',
            'heavy-queue.mjs',
        ]) {
            write(`repo/scripts/${name}`, readFileSync(join(SCRIPTS, name), 'utf8').replace(/\r/g, ''));
        }
        for (const name of ['bundle-sharing', 'bundle-load-order', 'bundle-smoke', 'bundle-parity', 'require-urls']) {
            write(`repo/scripts/check-${name}.mjs`, '');
        }
        write('repo/.gitignore', 'node_modules\ndist\n');
        write('repo/a.txt', 'one\n');
        write('repo/dist/Toolasha.user.js', 'x\n');
        write('repo/dist/libraries/a.js', 'x\n');
        write(
            'repo/node_modules/.bin/vitest',
            `#!/usr/bin/env bash
echo "vitest $* $GATES_TESTS" >>"${top}/calls"
if [ -n "\${LONG_vitest:-}" ]; then node "${top}/long.mjs"; fi
echo " Test Files  1 passed (1)"
exit "\${FAIL_vitest:-0}"
`
        );
        write(
            'bin/npx',
            `#!/usr/bin/env bash
if [ -n "\${MOVE_HEAD:-}" ] && [ "$1" = eslint ]; then git commit -q --allow-empty -m moved; fi
if [ -n "\${LONG_build:-}" ] && [ "$1" = rollup ]; then node "${top}/long.mjs"; fi
`
        );
        // A job that goes on until it is ended, in a child of its own as npx and Vitest have
        write(
            'long.mjs',
            `import fs from 'node:fs';
import { spawn } from 'node:child_process';
if (process.argv[2]) setInterval(() => fs.appendFileSync('${top}/beats', 'x'), 20);
else spawn(process.execPath, [process.argv[1], 'child'], { stdio: 'ignore' }).on('exit', () => process.exit(1));
`
        );
        write(
            'bin/gh',
            `#!/usr/bin/env bash
[ ! -e "${top}/gh/down" ] || exit 1
git --git-dir="${top}/origin.git" for-each-ref | grep -q refs/heads/gate/ && : >"${top}/gh/pushed"
case "$*" in
    "api repos/"*"runs?head_sha=\${EXPECT_SHA}&"*)
        if [ -e "${top}/gh/pushed" ]; then cat "${top}/gh/after.json"; else cat "${top}/gh/before.json"; fi ;;
    "api repos/"*"/jobs?per_page="*) cat "${top}/gh/jobs.json" ;;
    "api --allow-escape-sequences repos/"*"/logs") cat "${top}/gh/log.txt" ;;
    *) exit 1 ;;
esac
`
        );
        ok('chmod +x ../bin/* node_modules/.bin/*');
        ok(
            'git init -q --bare -b main ../origin.git && git init -q -b main && git remote add origin "$(cd ../origin.git && pwd)"'
        );
        ok('git config user.email t@t && git config user.name t && git config commit.gpgsign false');
        ok('git add -A && git commit -q -m "chore: base"');
        sha = ok('git rev-parse HEAD');
        // A line of its own: these runs must not wait for the real jobs of this PC, nor hold them up
        Object.assign(FAST, { EXPECT_SHA: sha, TOOLLENNIUM_HEAVY_DIR: `${top}/heavy`, TOOLLENNIUM_HEAVY_TURN: '' });
    });
    afterEach(() => rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

    const HERE = 'vitest run local';

    it.each([
        ['GitHub passes', { after: [run()] }, {}, false, 'GitHub passed'],
        ['cancelled', { after: [run({ conclusion: 'cancelled' })] }, {}, true, 'ended as cancelled: https://example'],
        ['no run shows up', {}, { GATES_GITHUB_START: '0' }, true, 'no run appeared'],
        ['it takes too long', { after: [run(GOING)] }, { GATES_GITHUB_LIMIT: '0' }, true, 'had not finished'],
        ['success without the tests', { after: [run()], list: jobs(job('lint')) }, {}, true, 'without running every'],
        ['a pass from before', { before: [run({ id: 1, head_branch: 'main' })] }, {}, false, 'GitHub already passed'],
        ['GATES_TESTS=local', { after: [run()] }, { GATES_TESTS: 'local' }, true, 'Test Files  1 passed'],
    ])('passes: %s', (_, answers, env, here, text) => {
        github(answers);
        const r = gates(env);
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain(text);
        expect(r.stdout).toContain('All gates passed.');
        expect(read('calls').includes(HERE)).toBe(here);
        expect(stamped()).toBe(true);
        expect(onOrigin()).toBe('');
    });

    it('fails on a failed run, naming the job and its tests without time or color', () => {
        github({
            after: [run({ conclusion: 'failure' })],
            list: jobs(job('lint'), job('test (4)', 'failure'), job('lint-and-build', 'failure')),
            log:
                '2026-12-28T23:32:55.9722128Z some output\r\n' +
                '2026-12-28T23:32:55.9725046Z \x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[43m threads \x1b[49m' +
                '\x1b[39m src/a.test.js\x1b[2m > \x1b[22mbreaks\r\n',
        });
        const r = gates();
        expect(r.status, r.stderr).toBe(1);
        expect(r.stdout).toContain(
            'FAIL job test (4)\n FAIL   threads  src/a.test.js > breaks\nTests failed on GitHub'
        );
        expect(read('calls')).toBe('');
        expect(stamped()).toBe(false);
        expect(onOrigin()).toBe('');
    });

    it('fails when the run here, after GitHub gave no result, fails', () => {
        github({ after: [run({ conclusion: 'cancelled' })] });
        const r = gates({ FAIL_vitest: '1' });
        expect(r.status).toBe(1);
        expect(r.stdout).not.toContain('All gates passed.');
        expect(stamped()).toBe(false);
    });

    it('runs the suite here when GitHub is down, refuses the push, or cannot see the changes', () => {
        github({ after: [run()] });
        write('gh/down', '');
        expect(gates().stdout).toContain('GitHub could not be reached');
        rmSync(join(top, 'gh/down'));
        write('origin.git/hooks/update', '#!/bin/sh\necho no new branches >&2\nexit 1\n');
        ok('chmod +x ../origin.git/hooks/update');
        expect(gates().stdout).toMatch(/could not be pushed: .*(gate\/|no new branches)/);
        rmSync(join(top, 'origin.git/hooks/update'));
        expect(stamped()).toBe(true);
        rmSync(join(repo, '.git/gates-passed'), { recursive: true });
        write('repo/a.txt', 'two\n');
        expect(gates().stdout).toContain('uncommitted changes');
        expect(stamped()).toBe(false);
        expect(read('calls').split(HERE)).toHaveLength(4);
        expect(existsSync(join(top, 'gh/pushed'))).toBe(false);
    });

    it('waits for the run of a branch another gates run made, and leaves that branch', () => {
        github({ after: [run(GOING)] });
        ok(`git update-ref refs/heads/x HEAD && git -C ../origin.git fetch -q ../repo x:gate/${sha}`);
        const r = gates({ GATES_GITHUB_LIMIT: '0' });
        expect(r.stdout).toContain('waiting for https://example.invalid/runs/2');
        expect(r.stdout).toContain('had not finished');
        expect(onOrigin()).toContain(sha);
    });

    // The date in the lock is set back first: it has to be kept fresh, or the session's guard ignores it
    it.each([
        ['GitHub', { GATES_TESTS: 'github' }, "grep -q 'waiting for' ../out"],
        ['the builds', { GATES_TESTS: 'local', LONG_build: '1' }, '[ -s ../beats ]'],
        ['the suite here', { GATES_TESTS: 'local', LONG_vitest: '1' }, '[ -s ../beats ]'],
    ])('interrupted while waiting for %s: ends all it started, its branch and its lock', async (name, env, ready) => {
        github({ after: [run(GOING)] });
        const r = sh(
            `${START} >../out 2>&1 & p=$!
until_ok() { for _ in $(seq 1 600); do eval "$1" && return; sleep 0.05; done; echo "never: $1"; }
until_ok "${ready}"
echo 1 >.git/gates-running; until_ok '[ "$(cat .git/gates-running)" -gt 1 ] 2>/dev/null'
git ls-remote origin "refs/heads/gate/*"; kill -TERM $p; wait $p; echo "exit $?"`,
            { ...FAST, ...env }
        );
        const beats = read('beats').length;
        expect(r.stdout).toBe(`${name === 'GitHub' ? `${sha}\trefs/heads/gate/${sha}\n` : ''}exit 143\n`);
        expect(onOrigin()).toBe('');
        expect(existsSync(join(repo, '.git/gates-running'))).toBe(false);
        expect(stamped()).toBe(false);
        await new Promise((done) => setTimeout(done, 200));
        expect(read('beats')).toHaveLength(beats);
    });

    it('counts the time limit from when it starts to wait for GitHub, not from the push', () => {
        const r = sh(
            `. scripts/gates-lib.sh; . scripts/github-suite.sh
GITHUB_SUITE_SHA=${SHA} GITHUB_SUITE_SINCE=-9999 GATES_GITHUB_POLL=0.05
_github_runs() { echo; }; _github_jobs() { echo; }
_github_read() { if [ "$1" = full ]; then echo yes; elif [ -e seen ]; then echo passed 2 success; else : >seen; echo running 2; fi; }
github_suite_wait; echo "result $? $GITHUB_SUITE_WHY"`
        );
        expect(r.stdout).toContain('result 0');
    });

    it('stamps nothing when HEAD moved meanwhile, and refuses an unknown GATES_TESTS', () => {
        github({ after: [run()] });
        const r = gates({ MOVE_HEAD: '1' });
        expect(r.status).toBe(1);
        expect(r.stdout).toContain('HEAD moved');
        expect(existsSync(join(repo, '.git/gates-passed'))).toBe(false);
        expect(gates({ GATES_TESTS: 'none' }).status).toBe(2);
    });
});
