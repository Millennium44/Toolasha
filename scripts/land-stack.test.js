import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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

describe('land-stack.sh wiring', () => {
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
