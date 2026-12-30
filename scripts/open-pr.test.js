import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// open-pr.sh and live-check.sh run for real here, in a throwaway origin + main checkout + integration worktree. Only
// gh and the node_modules tools are stubs; each stub logs its call.
const SCRIPTS = resolve(import.meta.dirname).replace(/\\/g, '/');

// Through bash, so a Windows drive letter's colon does not split PATH and let the real gh through
const STUBS = '$(cd ../bin && pwd)';

const entry = (title, body = 'Text.') => `### ${title}\n\n${body}\n`;
const changelog = (...entries) =>
    `# Changelog\n\n## Unreleased — branch \`main\`\n\n${entries.join('\n')}\n<!-- shipped in 1.0.0 -->\n\n- Old.\n`;

let top;
let repo;
let calls;

function sh(cmd, cwd = repo, env = {}) {
    return spawnSync('bash', ['-c', cmd], { encoding: 'utf8', cwd, env: { ...process.env, ...env } });
}
function ok(cmd, cwd = repo) {
    const r = sh(cmd, cwd);
    if (r.status !== 0) throw new Error(`${cmd}\n${r.stdout}\n${r.stderr}`);
    return r.stdout.trim();
}
function write(path, text, cwd = repo) {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
}
function commit(message, files, cwd = repo) {
    for (const [path, text] of Object.entries(files)) write(path, text, cwd);
    ok(`git add -A && git commit -q -m "${message}"`, cwd);
}
const log = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '');
const remoteSha = (branch) => ok(`git ls-remote origin refs/heads/${branch} | cut -f1`);
const openPr = (branch, extra = '', env = {}) =>
    sh(
        `PATH="${STUBS}:$PATH" bash scripts/open-pr.sh ${branch} --title "fix: a thing" --body-file "${top}/body.md" ${extra}`,
        repo,
        // Vitest is a stub here: its end is looked for at once, not after the second a real run is polled at
        { GATES_WATCH_POLL: '0.05', ...env }
    );

beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), 'open-pr-')).replace(/\\/g, '/');
    repo = `${top}/Toolasha`;
    calls = `${top}/calls.log`;
    ok(`git init -q --bare -b main origin.git && git clone -q origin.git Toolasha 2>/dev/null`, top);
    ok('git config user.email t@t && git config user.name t && git config commit.gpgsign false');
    // As in the real repository: the changelog is merged with its own driver (here plain union, the mangling part)
    ok('git config merge.changelog.driver "git merge-file --union %A %O %B"');
    for (const name of [
        'scripts/open-pr.sh',
        'scripts/live-check.sh',
        'scripts/gates-lib.sh',
        'scripts/fast-check.sh',
        'scripts/changelog-pr-entries.mjs',
        'scripts/pr-tests.mjs',
        'scripts/github-only.mjs',
        'scripts/test-warnings.mjs',
        'vitest.github-only.js',
    ]) {
        write(name, readFileSync(`${SCRIPTS}/../${name}`, 'utf8').replace(/\r/g, ''));
    }
    const lines = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    commit('chore: base', {
        '.gitignore': 'node_modules\n',
        '.gitattributes': '* text=auto eol=lf\nCHANGELOG.md merge=changelog\n',
        'CHANGELOG.md': changelog(entry('Kept', 'Kept text.'), entry('Older', 'Older text.')),
        'src/a.js': `${lines}\n`,
        'src/a.test.js': 'export const base = 1;\n',
        'src/b.js': 'export const b = 1;\n',
    });
    ok('git push -q origin main && git branch -q -u origin/main main');
    ok(`git worktree add -q --detach ../Toolasha-integ origin/main`);
    for (const tool of ['prettier', 'eslint', 'vitest']) {
        write(
            `node_modules/.bin/${tool}`,
            `#!/usr/bin/env bash\necho "${tool} $*" >>"${calls}"\n[ -z "\${FAIL_${tool}:-}" ]\n`,
            `${top}/Toolasha-integ`
        );
    }
    write(
        'bin/gh',
        `#!/usr/bin/env bash\necho "gh $*" >>"${calls}"\ncase "$2" in create) echo https://example.invalid/pull/7 ;; list) echo "\${OPEN_PR:-}" ;; esac\n`,
        top
    );
    write('body.md', '[x]\n', top);
    ok(`chmod +x bin/gh Toolasha-integ/node_modules/.bin/*`, top);
});
afterEach(() => rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/** main moves on by one source line and one changelog entry. */
function moveMain() {
    ok('git switch -q main');
    commit('fix: on main', {
        'src/b.js': 'export const b = 2;\n',
        'CHANGELOG.md': changelog(
            entry('From main', 'Main text.'),
            entry('Kept', 'Kept text.'),
            entry('Older', 'Older text.')
        ),
    });
    ok('git push -q origin main');
}
function branchWith(files, name = 'pr/x') {
    ok(`git switch -q -c ${name} main`);
    commit('fix: a thing', files);
    ok('git switch -q main');
}
const edited = () => readFileSync(`${repo}/src/a.js`, 'utf8').replace('v3 = 3', 'v3 = 33');

/** Vitest that dies before its summary on the first `crashes` calls, as it does under load on Windows. */
function crashingVitest(crashes) {
    write(
        'node_modules/.bin/vitest',
        `#!/usr/bin/env bash
echo "vitest $*" >>"${calls}"
[ "$(grep -c '^vitest ' "${calls}")" -gt ${crashes} ] && exit 0
echo "Native stack trace"
exit 3
`,
        `${top}/Toolasha-integ`
    );
}

describe('open-pr.sh', { timeout: 120_000 }, () => {
    it('runs tests that crashed before reporting once more, and opens the PR when they then pass', () => {
        branchWith({ 'src/a.js': edited() });
        crashingVitest(1);
        const r = openPr('pr/x');
        expect(r.stdout + r.stderr).toContain('crashed before reporting (exit 3); running it once more');
        expect(r.status).toBe(0);
        expect(log().match(/^vitest run/gm)).toHaveLength(2);
        expect(log()).toContain('gh pr create');
    });

    it('gives up after the second crash and pushes nothing', () => {
        branchWith({ 'src/a.js': edited() });
        crashingVitest(9);
        const r = openPr('pr/x');
        expect(r.status).not.toBe(0);
        expect(r.stdout + r.stderr).toContain('a test of the change failed');
        expect(log().match(/^vitest run/gm)).toHaveLength(2);
        expect(remoteSha('pr/x')).toBe('');
        expect(log()).not.toContain('gh pr create');
    });

    it('rebases a branch that was never pushed, keeps every entry and edit, and opens the PR', () => {
        branchWith({
            'src/a.js': edited(),
            'CHANGELOG.md': changelog(
                entry('Mine', 'My text.'),
                entry('Kept', 'Kept text, now with a fix.'),
                entry('Older', 'Older text.')
            ),
        });
        moveMain();
        const r = openPr('pr/x');
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain('https://example.invalid/pull/7');
        const head = ok('git rev-parse pr/x');
        expect(remoteSha('pr/x')).toBe(head);
        expect(ok('git rev-list --merges main..pr/x')).toBe('');
        expect(sh('git merge-base --is-ancestor origin/main pr/x').status).toBe(0);
        expect(ok('git show pr/x:CHANGELOG.md')).toBe(
            changelog(
                entry('Mine', 'My text.'),
                entry('From main', 'Main text.'),
                entry('Kept', 'Kept text, now with a fix.'),
                entry('Older', 'Older text.')
            ).trim()
        );
        // Always our own repository: gh alone may pick the upstream project
        const own = `${top.split('/').pop()}/origin`;
        expect(log()).toContain(`gh pr list --repo ${own} `);
        expect(log()).toContain(`gh pr create --repo ${own} --base main --head pr/x `);
        expect(log()).toMatch(/^vitest run --passWithNoTests .* src\/a\.test\.js$/m);
        expect(existsSync(`${repo}/.git/quick-passed/${head}`)).toBe(true);
        expect(existsSync(`${repo}/.git/gates-passed`)).toBe(false);
        expect(existsSync(`${repo}/.git/integ-lock`)).toBe(false);
    });

    it('merges main into a branch already on origin, so nothing is force-pushed', () => {
        branchWith({ 'src/a.js': edited() });
        ok('git push -q origin pr/x');
        const before = remoteSha('pr/x');
        moveMain();
        const r = openPr('pr/x');
        expect(r.status, r.stdout + r.stderr).toBe(0);
        const head = remoteSha('pr/x');
        expect(head).not.toBe(before);
        expect(sh(`git merge-base --is-ancestor ${before} ${head}`).status).toBe(0);
        expect(sh(`git merge-base --is-ancestor origin/main ${head}`).status).toBe(0);
    });

    it('sends new commits to the open PR with --update, and does nothing without one or without commits', () => {
        const update = (env = {}) =>
            sh(`PATH="${STUBS}:$PATH" bash scripts/open-pr.sh pr/x --update`, repo, {
                GATES_WATCH_POLL: '0.05',
                ...env,
            });
        const open = { OPEN_PR: 'https://example.invalid/pull/7' };
        branchWith({ 'src/a.js': edited() });
        ok('git push -q origin pr/x');
        const before = remoteSha('pr/x');
        expect(update(open).stdout).toContain('nothing was pushed');
        ok('git switch -q pr/x');
        commit('fix: the review point', { 'src/c.js': 'export const c = 1;\n' });
        moveMain();
        expect(update().stderr).toContain('no open PR into main');
        expect(update({ ...open, FAIL_vitest: '1' }).status).toBe(1);
        expect(remoteSha('pr/x')).toBe(before);
        const r = update(open);
        expect(r.status, r.stdout + r.stderr).toBe(0);
        const head = remoteSha('pr/x');
        expect(r.stdout).toContain(`pull/7 is now at ${head.slice(0, 9)}`);
        expect(head).toBe(ok('git rev-parse pr/x'));
        expect(sh(`git merge-base --is-ancestor ${before} ${head}`).status).toBe(0);
        expect(sh(`git merge-base --is-ancestor origin/main ${head}`).status).toBe(0);
        expect(log()).not.toContain('gh pr create');
    });

    it('moves the files of the worktree that has the branch, and refuses one with uncommitted work', () => {
        branchWith({ 'src/a.js': edited() });
        ok('git worktree add -q ../wt pr/x');
        moveMain();
        write('src/a.js', 'dirty\n', `${top}/wt`);
        const refused = openPr('pr/x');
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain('uncommitted changes');
        expect(readFileSync(`${top}/wt/src/a.js`, 'utf8')).toBe('dirty\n');
        ok('git checkout -q -- src/a.js', `${top}/wt`);
        const r = openPr('pr/x');
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(readFileSync(`${top}/wt/src/b.js`, 'utf8')).toContain('b = 2');
        expect(ok('git status --porcelain', `${top}/wt`)).toBe('');
    });

    it('leaves the branch alone on a real conflict, a failing test, or an entry both sides changed', () => {
        branchWith({ 'src/b.js': 'export const b = 3;\n' }, 'pr/conflict');
        branchWith({ 'src/a.js': edited() }, 'pr/red');
        branchWith(
            { 'CHANGELOG.md': changelog(entry('Kept', 'My version.'), entry('Older', 'Older text.')) },
            'pr/entry'
        );
        ok('git switch -q main');
        commit('fix: on main', {
            'src/b.js': 'export const b = 2;\n',
            'CHANGELOG.md': changelog(entry('Kept', 'Their version.'), entry('Older', 'Older text.')),
        });
        ok('git push -q origin main');
        const cases = [
            ['pr/conflict', {}, 'conflicts with main in: src/b.js'],
            ['pr/red', { FAIL_vitest: '1' }, 'a test of the change failed'],
            ['pr/entry', {}, 'could not rebuild CHANGELOG.md'],
        ];
        for (const [branch, env, message] of cases) {
            const before = ok(`git rev-parse ${branch}`);
            const r = openPr(branch, '', env);
            expect(r.status, branch).toBe(1);
            expect(r.stderr).toContain(message);
            expect(ok(`git rev-parse ${branch}`)).toBe(before);
            expect(remoteSha(branch)).toBe('');
            expect(ok('git status --porcelain', `${top}/Toolasha-integ`)).toBe('');
        }
        expect(log()).not.toContain('gh pr create');
        expect(existsSync(`${repo}/.git/quick-passed`)).toBe(false);
    });

    it('refuses main, a title release-please would drop, and a branch origin is ahead of', () => {
        branchWith({ 'src/a.js': edited() });
        expect(openPr('main').stderr).toContain('not a branch to open a PR from');
        expect(openPr('pr/x', '--title "Lab sim: a thing"').stderr).toContain('not a Conventional Commit');
        ok('git push -q origin pr/x && git switch -q pr/x');
        commit('fix: more', { 'src/c.js': 'export const c = 1;\n' });
        ok('git push -q origin pr/x && git switch -q main && git branch -q -f pr/x pr/x~1');
        expect(openPr('pr/x').stderr).toContain('origin has commits on pr/x');
    });
});

describe('live-check.sh', { timeout: 120_000 }, () => {
    const live = (args) => sh(`PATH="${STUBS}:$PATH" bash scripts/live-check.sh ${args}`);

    it('records a check that survives merging main, and not an edit of the code', () => {
        branchWith({ 'src/a.js': edited() });
        expect(live('pr/x --show').status).toBe(1);
        expect(live('pr/x "ok"').status).toBe(1);
        const r = live('pr/x "opened the panel on the test server" --not-checked "a real finger"');
        expect(r.status, r.stderr).toBe(0);
        moveMain();
        ok('git switch -q pr/x && git merge -q --no-edit main');
        const shown = live('pr/x --show');
        expect(shown.status).toBe(0);
        expect(shown.stdout).toContain('checked in the game: opened the panel on the test server');
        expect(shown.stdout).toContain('(not checked: a real finger)');
        commit('test: more', { 'src/a.test.js': 'export {};\n' });
        expect(live('pr/x --show').status).toBe(0);
        commit('fix: more', { 'src/b.js': 'export const b = 9;\n' });
        expect(live('pr/x --show').status).toBe(1);
    });

    it('refuses to reuse a check when merging main conflicted in the code', () => {
        branchWith({ 'src/a.js': edited() });
        expect(live('pr/x "opened the panel on the test server"').status).toBe(0);
        ok('git switch -q main');
        commit('fix: same file', { 'src/a.js': 'export const other = 1;\n' });
        ok('git push -q origin main && git switch -q pr/x');
        expect(sh('git merge -q --no-edit main').status).not.toBe(0);
        commit('merge', { 'src/a.js': 'export const both = 1;\n' });
        const shown = live('pr/x --show');
        expect(shown.stdout).toContain('no in-game check is recorded');
        expect(shown.status).toBe(1);
    });

    it('asks nothing of a branch that changes nothing in the game, and takes a reason when it cannot be checked', () => {
        branchWith({ 'scripts/tool.sh': 'true\n', 'src/a.test.js': 'export {};\n' }, 'pr/tool');
        expect(live('pr/tool --show').stdout).toContain('changes nothing in the game');
        branchWith({ 'src/a.js': edited() });
        expect(live('pr/x --none "needs a running guild trial"').status).toBe(0);
        expect(live('pr/x --show').stdout).toContain('not checked in the game: needs a running guild trial');
    });
});
