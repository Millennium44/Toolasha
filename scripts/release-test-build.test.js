import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SPLIT_MARKER } from './split-build.mjs';

// Everything runs against throwaway repositories: a copy of the script resolves "the main checkout" to the
// temporary one it sits in, so the real dist/ is never written.

const userscript = (version, body) => `// ==UserScript==\n// @version      ${version}\n// ==/UserScript==\n${body}\n`;

const BUILD = `
const fs = require('node:fs');
fs.mkdirSync('dist/libraries', { recursive: true });
fs.writeFileSync('dist/libraries/toolasha-core.js', 'core();');
fs.writeFileSync('dist/Toolasha.user.js', ['// ==UserScript==', '// @version      9.9.9',
    '// @require      https://example.invalid/toolasha-core.js', '// ==/UserScript==', 'entry();'].join('\\n'));
`;

// Stands in for a companion's build, including the mirror it writes into the main checkout next door
const COMPANION_BUILD = `
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const path = require('node:path');
const common = execSync('git rev-parse --path-format=absolute --git-common-dir').toString().trim();
const out = fs.readFileSync('source.txt', 'utf8');
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/Acme.user.js', out);
fs.writeFileSync(path.join(path.dirname(common), '..', 'Toolasha', 'dist', 'acme-dev.user.js'), out);
if (fs.existsSync(path.join(path.dirname(common), 'fail-build'))) process.exit(1);
`;

let base;
let main;
let acme;

const sh = (script, cwd) => spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd });
const must = (script, cwd) => {
    const result = sh(script, cwd);
    if (result.status !== 0) throw new Error(`${script}\n${result.stdout}${result.stderr}`);
    return result.stdout;
};
const put = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
};
const read = (name) => readFileSync(join(main, 'dist', name), 'utf8');
const run = (args) => sh(`bash scripts/release-test-build.sh ${args}`, main);
const ok = (args) => {
    const result = run(args);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
};

const DEV = userscript('1.0.0.1', "buildStamp = 'dev'");
const ACME_DEV = userscript('2.0.1.5', 'acmeDev();');

beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'release-test-')).replace(/\\/g, '/');
    main = `${base}/Toolasha`;
    acme = `${base}/acme`;
    const init = 'git init -q -b main && git config user.email t@t && git config user.name t';

    mkdirSync(`${main}/scripts`, { recursive: true });
    for (const name of ['release-test-build.sh', 'split-build.mjs']) {
        copyFileSync(resolve(import.meta.dirname, name), join(main, 'scripts', name));
    }
    put(`${main}/package.json`, JSON.stringify({ scripts: { build: 'node build.cjs' } }));
    put(`${main}/build.cjs`, BUILD);
    put(`${main}/.gitignore`, 'dist/\nnode_modules/\n');
    must(`${init} && git add . && git commit -q -m "chore: base" && git remote add origin . && git fetch -q`, main);
    must('git worktree add -q --detach ../Toolasha-devload origin/main', main);
    mkdirSync(`${base}/Toolasha-devload/node_modules`);

    put(`${acme}/package.json`, JSON.stringify({ scripts: { build: 'node build.cjs' } }));
    put(`${acme}/build.cjs`, COMPANION_BUILD);
    put(`${acme}/.gitignore`, 'dist/\n.claude/\nfail-build\n');
    put(`${acme}/source.txt`, userscript('2.0.0', 'released();'));
    must(`${init} && git add . && git commit -q -m "chore: release 2.0.0"`, acme);
    put(`${acme}/source.txt`, userscript('2.0.0', 'unreleased();'));
    must('git commit -q -am "feat: not released yet"', acme);

    put(`${main}/dist/Toolasha-dev.user.js`, DEV);
    put(`${main}/dist/acme-dev.user.js`, ACME_DEV);
    put(`${main}/dist/acme-dev-loader.user.js`, 'loader');
}, 120000);

afterEach(() => rmSync(base, { recursive: true, force: true }));

const load = () => `load --companion-dir "${acme}" --released`;

describe('release-test-build.sh', { timeout: 120000 }, () => {
    it('knows the split marker split-build.mjs writes', () => {
        const script = readFileSync(resolve(import.meta.dirname, 'release-test-build.sh'), 'utf8');
        expect(script).toContain(`marker='${SPLIT_MARKER}'`);
    });

    it('loads the split build and the released companion, and restore puts both back', () => {
        const out = ok(load());
        expect(out).toMatch(/loader reports 9\.9\.9\.\d{14}/);
        expect(read('Toolasha-dev.user.js')).toContain(SPLIT_MARKER);
        expect(read('acme-dev.user.js')).toContain('released();');
        expect(read('acme-dev.user.js')).toMatch(/@version {6}2\.0\.0\.\d{14}/);
        // Only the temporary worktree is gone, and the lock with it
        expect(readdirSync(`${acme}/.claude/worktrees`)).toEqual([]);
        expect(must('git worktree list', acme).trim().split('\n')).toHaveLength(1);
        expect(existsSync(`${main}/.git/worktrees/Toolasha-devload/devload-running`)).toBe(false);

        const back = ok('restore');
        expect(back).toContain("buildStamp = 'dev'");
        expect(read('Toolasha-dev.user.js')).toBe(DEV);
        expect(read('acme-dev.user.js')).toBe(ACME_DEV);
        expect(existsSync(`${main}/dist/release-test-keep`)).toBe(false);
    });

    it('a companion released as several files is loaded in its release shape', () => {
        const scripts = { build: 'node build.cjs', 'build:release-shape': 'node shape.cjs' };
        put(`${acme}/package.json`, JSON.stringify({ scripts }));
        const shape = userscript('2.1.0.202612281900', 'bothFiles();');
        put(
            `${acme}/shape.cjs`,
            `const fs = require('node:fs');
            fs.mkdirSync('dist/release', { recursive: true });
            fs.writeFileSync('dist/release/Acme.user.js', 'needs its second file');
            fs.writeFileSync('dist/release/AcmeLibrary.js', 'second file');
            fs.writeFileSync('dist/release/Acme.release-shape.user.js', ${JSON.stringify(shape)});`
        );
        must('git add . && git commit -q -m "chore: release 2.1.0"', acme);
        ok(load());
        expect(read('acme-dev.user.js')).toContain('bothFiles();');
        expect(read('acme-dev.user.js')).toMatch(/@version {6}2\.1\.0\.202612281900\.\d{14}/);
        ok('restore');
        expect(read('acme-dev.user.js')).toBe(ACME_DEV);
    });

    it('--companion-ref loads a companion commit that is not released, and restore puts its dev copy back', () => {
        must('git branch next && git checkout -q HEAD~1', acme);
        const there = `load --companion-dir "${acme}" --companion-ref`;
        expect(ok(`${there} next`)).toContain('feat: not released yet');
        expect(read('acme-dev.user.js')).toContain('unreleased();');
        ok('restore');
        expect(read('acme-dev.user.js')).toBe(ACME_DEV);
        expect(run(`${there} nowhere`).stderr).toContain('no such ref');
        expect(run(`${there} next --released`).stderr).toContain('pass one');
        expect(run('load --companion-ref next').stderr).toContain('needs --companion-dir');
        expect(read('Toolasha-dev.user.js')).toBe(DEV);
    });

    it('a second load never keeps the split or released build as the dev build', () => {
        ok(load());
        ok(load());
        ok('restore');
        expect(read('Toolasha-dev.user.js')).toBe(DEV);
        expect(read('acme-dev.user.js')).toBe(ACME_DEV);
    });

    it('restore leaves a file rebuilt since load', () => {
        ok(load());
        const newer = userscript('1.0.0.2', "buildStamp = 'newer'");
        put(`${main}/dist/Toolasha-dev.user.js`, newer);
        put(`${main}/dist/acme-dev.user.js`, 'newer companion');
        expect(ok('restore')).toContain('rebuilt since load');
        expect(read('Toolasha-dev.user.js')).toBe(newer);
        expect(read('acme-dev.user.js')).toBe('newer companion');
    });

    it('restore with nothing kept changes nothing and says so', () => {
        expect(ok('restore')).toContain('nothing kept; nothing changed');
        expect(read('Toolasha-dev.user.js')).toBe(DEV);
    });

    it('a failed companion build puts its dev copy back and touches nothing else', () => {
        put(`${acme}/fail-build`, '');
        expect(run(load()).status).not.toBe(0);
        expect(read('acme-dev.user.js')).toBe(ACME_DEV);
        expect(read('Toolasha-dev.user.js')).toBe(DEV);
        expect(existsSync(`${main}/dist/release-test-keep`)).toBe(false);
        expect(readdirSync(`${acme}/.claude/worktrees`)).toEqual([]);
    });

    describe('into another folder with --dist', () => {
        const scratch = () => `${base}/scratch`;
        const loadThere = () => run(`${load()} --dist "${scratch()}"`);
        beforeEach(() => {
            put(`${scratch()}/Toolasha-dev.user.js`, DEV);
            put(`${scratch()}/acme-dev.user.js`, 'scratch copy');
        });

        it('leaves the served companion copy as it was, though its build writes there', () => {
            const result = loadThere();
            expect(result.status, result.stdout + result.stderr).toBe(0);
            expect(readFileSync(`${scratch()}/acme-dev.user.js`, 'utf8')).toContain('released();');
            expect(read('acme-dev.user.js')).toBe(ACME_DEV);
            ok(`restore --dist "${scratch()}"`);
            expect(readFileSync(`${scratch()}/acme-dev.user.js`, 'utf8')).toBe('scratch copy');
            expect(existsSync(`${scratch()}/release-test-keep`)).toBe(false);
        });

        it('leaves it as it was when that build fails', () => {
            put(`${acme}/fail-build`, '');
            expect(loadThere().status).not.toBe(0);
            expect(read('acme-dev.user.js')).toBe(ACME_DEV);
            expect(readFileSync(`${scratch()}/acme-dev.user.js`, 'utf8')).toBe('scratch copy');
        });

        it('does not leave a served copy behind where there was none', () => {
            rmSync(`${main}/dist/acme-dev.user.js`);
            expect(loadThere().status).toBe(0);
            expect(existsSync(`${main}/dist/acme-dev.user.js`)).toBe(false);
        });
    });

    it('finds a release commit that is not pushed yet', () => {
        must('git update-ref refs/remotes/origin/main HEAD', acme);
        put(`${acme}/source.txt`, userscript('2.1.0', 'newRelease();'));
        must('git commit -q -am "chore: release 2.1.0"', acme);
        expect(ok(`${load()} --dry-run`)).toContain('chore: release 2.1.0');
    });

    it('writes nothing on a dry run', () => {
        const out = ok(`${load()} --dry-run`);
        expect(out).toContain('chore: release 2.0.0');
        expect(out).toContain('acme-dev.user.js');
        expect(read('Toolasha-dev.user.js')).toBe(DEV);
        expect(existsSync(`${main}/dist/release-test-keep`)).toBe(false);
    });

    it('asks for the file name when it cannot tell which copy is the companion', () => {
        put(`${main}/dist/other-dev.user.js`, 'other');
        const result = run(load());
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('--companion-file');
        ok(`${load()} --companion-file acme-dev.user.js`);
    });

    it('refuses while dev-load-branch.sh holds its lock', () => {
        put(`${main}/.git/worktrees/Toolasha-devload/devload-running`, '');
        expect(run('load').stderr).toContain('already running');
        expect(read('Toolasha-dev.user.js')).toBe(DEV);
    });
});
