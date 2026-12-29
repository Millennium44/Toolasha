import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// land-stack.sh pushes to main, so it is never run here: the one function that decides what happens to the author's
// other PRs after a landing is cut out of the script and run against stubs of gh, git and the sync step.
const SCRIPT = readFileSync(resolve(import.meta.dirname, 'land-stack.sh'), 'utf8').replace(/\r/g, '');

function extractFunction(name) {
    const start = SCRIPT.indexOf(`\n${name}() {`);
    const end = SCRIPT.indexOf('\n}\n', start);
    return SCRIPT.slice(start + 1, end + 3);
}

/** Runs sync_other_prs with `gh pr list` returning `rows` (tab separated) and `gh pr view` giving `mergeable[n]`. */
function syncOthers({ rows, mergeable, landed = ['10'], syncRc = {} }) {
    const cases = Object.entries(mergeable)
        .map(([n, m]) => `${n}) echo ${m} ;;`)
        .join(' ');
    const syncCases = Object.entries(syncRc)
        .map(
            ([n, rc]) =>
                `${n}) ${rc === 3 ? 'echo "PR #$1: synced after the landing: pushed"' : 'echo "FAIL: PR #$1: conflicts in more than CHANGELOG.md" >&2'}; exit ${rc} ;;`
        )
        .join(' ');
    const script = `
declare -A HEAD_SHA BRANCH
PRS=(${landed.join(' ')}); INTEG=/nowhere
git() { return 0; }
sleep() { :; }
gh() {
  # The real call must ask for labels: without them gh prints only the first five columns
  if [ "$2" = list ]; then case "$*" in *labels*) printf '%b' '${rows}' ;; *) printf '%b' '${rows}' | cut -f1-5 ;; esac; return 0; fi
  case "$3" in ${cases} esac
}
sync_changelog_conflict() { case "$1" in ${syncCases} esac; }
${extractFunction('sync_other_prs')}
sync_other_prs
`;
    return spawnSync('bash', ['-c', script], { encoding: 'utf8' });
}

describe('land-stack sync_other_prs', () => {
    it('syncs a conflicting PR, prints one line for it, and skips the rest', () => {
        const rows = [
            '10\\tlanded\\taaa\\tmain\\tfalse', // in this run: skipped
            '11\\tchangelog-only\\tbbb\\tmain\\tfalse', // conflicts on the changelog alone: synced
            '12\\tclean\\tccc\\tmain\\tfalse', // mergeable: untouched
            '13\\telsewhere\\tddd\\tmain\\tfalse', // conflicts in code: skipped with a reason
            '14\\tstacked\\teee\\tother-branch\\tfalse', // not based on main: untouched
            '15\\tfork\\tfff\\tmain\\ttrue', // fork: untouched
        ].join('\\n');
        const r = syncOthers({
            rows: `${rows}\\n`,
            mergeable: { 11: 'CONFLICTING', 12: 'MERGEABLE', 13: 'CONFLICTING' },
            syncRc: { 11: 3, 13: 1 },
        });
        expect(r.status).toBe(0);
        const lines = r.stdout.trim().split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain('PR #11: synced after the landing');
        expect(lines[1]).toContain('PR #13: not synced (PR #13: conflicts in more than CHANGELOG.md)');
    });

    it('never syncs a release-please PR, by branch name or by autorelease label, and says why', () => {
        const rows = [
            '21\\trelease-please--branches--main\\tr1\\tmain\\tfalse',
            '22\\tsome-branch\\tr2\\tmain\\tfalse\\tbug,autorelease: pending',
            '23\\tplain\\tr3\\tmain\\tfalse\\tbug',
        ].join('\\n');
        const r = syncOthers({
            rows: `${rows}\\n`,
            mergeable: { 21: 'CONFLICTING', 22: 'CONFLICTING', 23: 'CONFLICTING' },
            syncRc: { 21: 3, 22: 3, 23: 3 },
        });
        const lines = r.stdout.trim().split('\n');
        expect(lines).toHaveLength(3);
        expect(lines[0]).toContain('PR #21: skipped (release-please branch');
        expect(lines[1]).toContain('PR #22: skipped (carries an autorelease label');
        expect(lines[2]).toContain('PR #23: synced after the landing');
    });

    it('says so, and syncs nothing, when GitHub never reports whether a PR conflicts', () => {
        const r = syncOthers({
            rows: '11\\tbranch\\tbbb\\tmain\\tfalse\\n',
            mergeable: { 11: 'UNKNOWN' },
            syncRc: { 11: 3 },
        });
        expect(r.stdout).toContain('PR #11: not synced (GitHub has not said');
        expect(r.stdout).not.toContain('synced after the landing');
    });
});

/**
 * Runs check_revert_pairs in a throwaway repo. `prs` maps a PR number to its commits, oldest first; `$<name>` in a
 * body becomes the sha of the commit saved under that name, and `main` holds commits already landed.
 */
function revertPairs({ prs, main = [], merge = [], allow = 0 }) {
    const dir = mkdtempSync(join(tmpdir(), 'land-stack-'));
    const commit = ({ subject, body = '', as = 'last' }) =>
        `git commit -q --allow-empty -m "$(cat <<'S'\n${subject}\nS\n)" -m "${body}"; ${as}=$(git rev-parse HEAD)`;
    const branches = Object.entries(prs).map(
        ([n, commits]) =>
            `git checkout -q --detach origin/main\n${commits.map(commit).join('\n')}\ngit update-ref refs/pr/${n} HEAD`
    );
    const script = `
set -euo pipefail
git init -q .; git config user.email t@example.invalid; git config user.name t; git config commit.gpgsign false
git config core.hooksPath /dev/null
git commit -q --allow-empty -m 'chore: root'
${main.map(commit).join('\n')}
git update-ref refs/remotes/origin/main HEAD
${branches.join('\n')}
declare -A MERGE_PR PARENT
${merge.map((n) => `MERGE_PR[${n}]=1`).join('\n')}
PRS=(${Object.keys(prs).join(' ')}); ALLOW_REVERTS=${allow}
die() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "==> $*"; }
${extractFunction('range_base')}
${extractFunction('check_revert_pairs')}
check_revert_pairs
echo passed
`;
    try {
        return spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd: dir });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

// Each case builds a throwaway repo with about fifteen git calls through bash, which on Windows
// sits right at the default 5 s and fails the gates whenever the machine is busy.
describe('land-stack check_revert_pairs', { timeout: 60_000 }, () => {
    const fix = { subject: 'fix: item finder notes a chest key priced at craft cost', as: 'fix' };
    const other = { subject: 'fix: something else' };

    it('refuses a revert that names the commit by sha, even under another subject', () => {
        const r = revertPairs({
            prs: { 10: [fix, other, { subject: 'fix: drop the key note', body: 'This reverts commit $fix.' }] },
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(fix.subject);
        expect(r.stderr).toContain('fix: drop the key note (PR #10)');
        expect(r.stdout).not.toContain('passed');
    });

    it.each([
        'revert: item finder notes a chest key priced at craft cost',
        'Revert "fix: item finder notes a chest key priced at craft cost"',
    ])('refuses a revert whose sha is stale after a rebase, by subject: %s', (subject) => {
        const r = revertPairs({ prs: { 10: [fix, { subject, body: `This reverts commit ${'a'.repeat(40)}.` }] } });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('--allow-reverts');
    });

    it('finds a pair split across two PRs, and one in a PR landed as a merge', () => {
        const revert = { subject: 'revert: item finder notes a chest key priced at craft cost' };
        expect(revertPairs({ prs: { 10: [fix], 11: [other, revert] } }).status).toBe(1);
        expect(revertPairs({ prs: { 10: [fix, revert] }, merge: [10] }).status).toBe(1);
    });

    it('lets through a revert of something already on main, and a run with no revert', () => {
        const revert = { subject: 'revert: old thing', body: 'This reverts commit $old.' };
        const landed = revertPairs({ main: [{ subject: 'fix: old thing', as: 'old' }], prs: { 10: [other, revert] } });
        expect(landed.stderr).toBe('');
        expect(landed.stdout).toContain('passed');
        expect(revertPairs({ prs: { 10: [fix, other] } }).stdout).toContain('passed');
    });

    it('lands the pair with --allow-reverts, naming it', () => {
        const r = revertPairs({
            prs: { 10: [fix, { subject: 'fix: drop it', body: 'This reverts commit $fix.' }] },
            allow: 1,
        });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain(fix.subject);
        expect(r.stdout).toContain('passed');
    });
});

describe('land-stack check_live', () => {
    const live = ({ push, recorded }) =>
        spawnSync(
            'bash',
            [
                '-c',
                `PUSH=${push}
die() { echo "FAIL: $*" >&2; exit 1; }
live_check_require() { echo "$1: note"; return ${recorded ? 0 : 1}; }
${extractFunction('check_live')}
check_live 7 base head; echo landed`,
            ],
            { encoding: 'utf8' }
        );

    it('stops a push without an in-game check on record, and only warns a dry run', () => {
        const refused = live({ push: 1, recorded: false });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain('PR #7: note');
        expect(refused.stdout).not.toContain('landed');
        expect(live({ push: 0, recorded: false }).stdout).toContain('landed');
        expect(live({ push: 1, recorded: true }).stdout).toContain('landed');
    });
});

describe('land-stack check_live_early', () => {
    // Under the script's own `set -euo pipefail`, so an unset name fails here and not at the next landing
    const early = ({ info, fetch = 0 }) =>
        spawnSync(
            'bash',
            [
                '-c',
                `set -euo pipefail
PUSH=1
REPO=Own/Repo
die() { echo "FAIL: $*" >&2; exit 1; }
gh() { echo "gh $*" >&2; ${info}; }
git() { echo "git $*" >&2; return ${fetch}; }
live_check_require() { echo "require $*"; }
${extractFunction('check_live')}
${extractFunction('check_live_early')}
check_live_early 7; echo passed`,
            ],
            { encoding: 'utf8' }
        );

    it('reads the PR from our repository and checks its head against its own base', () => {
        const r = early({ info: `printf 'pr/below\\tabc123\\n'` });
        expect(r.status, r.stderr).toBe(0);
        expect(r.stderr).toContain('gh pr view 7 --repo Own/Repo ');
        expect(r.stderr).toContain('+refs/heads/pr/below:refs/remotes/origin/pr/below pull/7/head');
        expect(r.stdout).toContain('require PR #7 origin/pr/below abc123');
        expect(r.stdout).toContain('passed');
    });

    it('stops when the PR cannot be read or fetched', () => {
        expect(early({ info: 'return 1' }).stderr).toContain('could not read the head of PR #7');
        expect(early({ info: `printf 'main\\tabc\\n'`, fetch: 1 }).stderr).toContain('could not fetch PR #7');
    });
});

describe('land-stack merge_pr', { timeout: 60_000 }, () => {
    it('keeps the edits a merged PR made to existing entries, and counts added less removed', () => {
        const r = spawnSync(
            'bash',
            [
                '-c',
                `set -euo pipefail
SCRIPT_DIR=scripts
declare -A PRE_SHA ENTRIES STACKED_SHA BRANCH=([7]=pr/x)
die() { echo "FAIL: $*" >&2; exit 1; }
git() { case "$1" in rev-parse) echo abc123456789 ;; esac; }
node() { echo "node $*" >&2; printf 'added: A\\nadded: B\\nedited: C\\nremoved: D\\nwrote CHANGELOG.md\\n'; }
${extractFunction('merge_pr')}
merge_pr 7`,
            ],
            { encoding: 'utf8' }
        );
        expect(r.status, r.stderr).toBe(0);
        expect(r.stderr).toContain('--pr refs/pr/7 --base HEAD --with-edits --write');
        expect(r.stdout).toContain('(1 changelog entries)');
    });
});

describe('land-stack run_full_checks', () => {
    const PASS = "echo 'All gates passed.'";
    it.each([
        ['a pass', { gates: PASS }, 0, 'gates ran with github'],
        ['GATES_TESTS=local', { gates: PASS, env: 'local' }, 0, 'gates ran with local'],
        ['--skip-ci: the suite does not wait for a GitHub that is down', { gates: PASS, skip: 1 }, 0, 'with local'],
        ['a failure', { gates: 'exit 1' }, 1, 'gates failed'],
        ['an end without the pass line', { gates: 'true' }, 1, 'did not report'],
        ['a stack that moved meanwhile', { gates: PASS, head: 'other' }, 1, 'changed while the gates ran'],
        ['files that changed meanwhile', { gates: PASS, dirty: 1 }, 1, 'changed while the gates ran'],
    ])('%s', (_, { gates, env = '', skip = 0, head = 'top', dirty = 0 }, status, text) => {
        const script = `set -euo pipefail
TOP=top; SKIP_CI=${skip}; INTEG=/integ
note() { :; }
die() { echo "FAIL: $*" >&2; exit 1; }
git() { case "$1" in rev-parse) echo ${head} ;; diff) return ${dirty} ;; esac; }
bash() { case "$1" in *gates.sh) ran="$GATES_TESTS"; ( ${gates} ) ;; esac; }
${extractFunction('run_full_checks')}
run_full_checks; echo "gates ran with $ran"`;
        const r = spawnSync('bash', ['-c', script], {
            encoding: 'utf8',
            env: { ...process.env, GATES_TESTS: env },
        });
        expect(r.status, r.stderr).toBe(status);
        expect(r.stdout + r.stderr).toContain(text);
    });
});

describe('land-stack.sh wiring', () => {
    it('asks for the in-game check before taking the lock, and again on the heads it lands', () => {
        const early = SCRIPT.indexOf('do check_live_early "$n"; done');
        const lock = SCRIPT.indexOf('\ninteg_lock_acquire ');
        const again = SCRIPT.indexOf('do check_live "$n" "$(range_base "$n")" "refs/pr/$n"; done');
        expect(early).toBeGreaterThan(-1);
        expect(lock).toBeGreaterThan(early);
        expect(again).toBeGreaterThan(lock);
        expect(SCRIPT.indexOf('\nstack_prs\n')).toBeGreaterThan(again);
    });

    it('looks for a commit and its revert before CI is read and anything is stacked', () => {
        const flow = SCRIPT.slice(SCRIPT.indexOf('integ_lock_acquire "land-stack'));
        expect(flow.indexOf('\ncheck_revert_pairs\n')).toBeGreaterThan(flow.indexOf('check_pr_state "$n"'));
        expect(flow.indexOf('\ncheck_revert_pairs\n')).toBeLessThan(flow.indexOf('check_ci "$n"'));
        expect(SCRIPT).toContain('--allow-reverts) ALLOW_REVERTS=1');
    });

    it('syncs the others only after a --push, and never forces a branch for them', () => {
        const mainFlow = SCRIPT.slice(SCRIPT.indexOf('\nif [ "$PUSH" -eq 1 ]; then\n    push_all'));
        expect(mainFlow).toContain('sync_other_prs');
        expect(extractFunction('sync_other_prs')).not.toMatch(/--force|-f /);
    });

    it('offers an opt-out and refuses merged or claimed PRs before taking the lock', () => {
        expect(SCRIPT).toContain('--no-sync-others) SYNC_OTHERS=0');
        const before = SCRIPT.slice(0, SCRIPT.indexOf('integ_lock_acquire "land-stack'));
        expect(before).toContain('integ_pr_claimed "$n"');
        expect(before).toContain('is already merged');
    });
});
