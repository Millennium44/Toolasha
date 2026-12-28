import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeClaim, freeClaim, listClaims, readClaim, takeClaim } from './claim.mjs';

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 28, 18, 0);
let dir;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claims-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const take = (chat, thing = '32030', extra = {}, now = NOW) =>
    takeClaim(dir, { thing, chat, what: 'a check', ...extra }, now);

describe('claims', () => {
    it('refuse another chat until they end, and name the holder', () => {
        expect(take('chat-a', '32030', { as: 'Big projects', minutes: 20 }).ok).toBe(true);
        const refused = take('chat-b', '32030', {}, NOW + 19 * MINUTE);
        expect(refused.ok).toBe(false);
        expect(describeClaim(refused.claim, NOW + 19 * MINUTE)).toMatch(
            /^32030: Big projects, a check, until \d\d:\d\d \(1 min left\)$/
        );
        expect(take('chat-b', '32030', {}, NOW + 20 * MINUTE).ok).toBe(true);
    });

    it('are separate for each thing', () => {
        take('chat-a', '32030');
        expect(take('chat-b', 'dist').ok).toBe(true);
        expect(listClaims(dir, NOW).map(({ thing, chat }) => `${thing} ${chat}`)).toEqual([
            '32030 chat-a',
            'dist chat-b',
        ]);
        expect(listClaims(dir, NOW + 31 * MINUTE)).toEqual([]);
    });

    it('renew for their own chat without getting shorter or losing the name', () => {
        take('chat-a', 'dist', { minutes: 60, as: 'Big projects' });
        const renewed = take('chat-a', 'dist', { minutes: 5, what: 'another build' }, NOW + MINUTE);
        expect(renewed.claim).toMatchObject({
            as: 'Big projects',
            what: 'another build',
            until: NOW + 60 * MINUTE,
        });
    });

    it('are given back only by the chat that holds them', () => {
        take('chat-a');
        expect(freeClaim(dir, '32030', 'chat-b', NOW).ok).toBe(false);
        expect(readClaim(dir, '32030', NOW).chat).toBe('chat-a');
        expect(freeClaim(dir, '32030', 'chat-a', NOW).ok).toBe(true);
        expect(take('chat-b').ok).toBe(true);
    });

    it('can be taken over with force, which reports who held it', () => {
        take('chat-a');
        expect(take('chat-b', '32030', { force: true })).toMatchObject({ ok: true, before: { chat: 'chat-a' } });
    });

    it('refuse a name that would leave the folder, no purpose, no chat and no time', () => {
        for (const bad of [{ thing: '../x' }, { what: ' ' }, { chat: '' }, { minutes: 0 }, { minutes: NaN }]) {
            expect(() => takeClaim(dir, { thing: 'dist', chat: 'chat-a', what: 'x', ...bad }, NOW)).toThrow();
        }
    });

    it('treat a damaged file as free', () => {
        writeFileSync(join(dir, 'dist.json'), '{"until":');
        expect(readClaim(dir, 'dist', NOW)).toBe(null);
        expect(take('chat-a', 'dist').ok).toBe(true);
    });
});

const git = (cwd, ...args) => {
    const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
        cwd,
        encoding: 'utf8',
    });
    if (run.status !== 0) throw new Error(run.stderr);
    return run.stdout.trim();
};
const envFor = (chat) => ({ ...process.env, CLAUDE_CODE_SESSION_ID: chat });

describe('the command line', () => {
    it('lets one of several chats asking at once win', async () => {
        git(dir, 'init', '-q');
        const codes = await Promise.all(
            ['a', 'b', 'c', 'd'].map(
                (chat) =>
                    new Promise((done) => {
                        spawn(process.execPath, [join(import.meta.dirname, 'claim.mjs'), 'take', 'dist', 'x'], {
                            cwd: dir,
                            env: envFor(chat),
                        }).on('close', done);
                    })
            )
        );
        expect(codes.sort()).toEqual([0, 1, 1, 1]);
    });
});

// A throwaway repository with a copy of the script, so the real dist/ and ../Toolasha-devload are never touched
describe('dev-load-branch.sh', () => {
    let main;
    const load = (chat, ...args) => {
        const run = spawnSync('bash', ['scripts/dev-load-branch.sh', ...args], {
            cwd: main,
            encoding: 'utf8',
            env: envFor(chat),
        });
        return { ...run, all: run.stdout + run.stderr };
    };
    const built = () => readFileSync(join(main, 'dist', 'Toolasha-dev.user.js'), 'utf8');

    beforeEach(() => {
        main = join(dir, 'main');
        mkdirSync(join(main, 'scripts'), { recursive: true });
        for (const file of ['claim.mjs', 'dev-load-branch.sh']) {
            copyFileSync(join(import.meta.dirname, file), join(main, 'scripts', file));
        }
        writeFileSync(join(main, 'scripts', 'setup-merge-driver.mjs'), '');
        writeFileSync(
            join(main, 'build.mjs'),
            `import fs from 'node:fs';
fs.mkdirSync('dist', { recursive: true });
const stamp = fs.readFileSync('stamp.txt', 'utf8').trim();
fs.writeFileSync('dist/Toolasha-dev.user.js', '// ==UserScript==\\n// @version      9.9.9.' + stamp + '\\n');`
        );
        writeFileSync(join(main, 'package.json'), '{"type":"module","scripts":{"build:dev":"node build.mjs"}}');
        writeFileSync(join(main, 'stamp.txt'), '20261228150000');
        writeFileSync(join(main, '.gitignore'), 'dist\nnode_modules\n');
        git(main, 'init', '-q', '-b', 'main');
        git(main, 'add', '.');
        git(main, 'commit', '-qm', 'chore: one');
        git(main, 'switch', '-qc', 'feat/two');
        writeFileSync(join(main, 'stamp.txt'), '20261228151000');
        git(main, 'commit', '-qam', 'feat: two');
        git(main, 'switch', '-q', 'main');
        git(main, 'remote', 'add', 'origin', main);
        git(main, 'fetch', '-q', 'origin');
        git(main, 'worktree', 'add', '-q', '--detach', join(dir, 'Toolasha-devload'), 'main');
        mkdirSync(join(dir, 'Toolasha-devload', 'node_modules'));
        mkdirSync(join(main, 'dist'));
    });

    // Each load is a build with a dozen processes behind it, so a claim another chat holds is written directly
    const heldBy = (chat) =>
        takeClaim(join(main, '.git', 'claims'), { thing: 'dist', chat, what: 'test build of main' });
    const claims = () => readClaim(join(main, '.git', 'claims'), 'dist');

    it('claims the build it loads, for the chat that loads it, and records what it holds', () => {
        const run = load('chat-a', 'main', 'feat/two');
        expect(run.all).toContain("buildStamp = '2026-12-28T15:10:00Z'");
        expect(run.status).toBe(0);
        expect(claims()).toMatchObject({ chat: 'chat-a', what: 'test build of main + feat/two' });
        const manifest = readFileSync(join(main, 'dist', 'dev-build-manifest.json'), 'utf8');
        expect(JSON.parse(manifest)).toMatchObject({
            stamp: '2026-12-28T15:10:00Z',
            merged: [{ ref: 'feat/two', sha: git(main, 'rev-parse', '--short', 'feat/two') }],
        });
    });

    it("refuses to replace another chat's build, and does once that chat gives it up", () => {
        heldBy('chat-a');
        const refused = load('chat-b', 'main');
        expect(refused.status).toBe(1);
        expect(refused.all).toContain('chat chat-a, test build of main');
        expect(existsSync(join(main, 'dist', 'Toolasha-dev.user.js'))).toBe(false);

        spawnSync(process.execPath, ['scripts/claim.mjs', 'free', 'dist'], { cwd: main, env: envFor('chat-a') });
        expect(load('chat-b', 'main').status).toBe(0);
        expect(built()).toContain('20261228150000');
    });

    it('replaces it with --replace, naming the build that goes', () => {
        heldBy('chat-a');
        writeFileSync(join(main, 'dist', 'Toolasha-dev.user.js'), '// @version      9.9.9.20261228152000\n');
        writeFileSync(
            join(main, 'dist', 'dev-build-manifest.json'),
            '{\n  "stamp": "2026-12-28T15:20:00Z",\n  "base": "origin/main",\n  "baseSha": "abc",\n  "merged": [\n    {"ref": "feat/x", "sha": "def"}\n  ]\n}\n'
        );
        const forced = load('chat-b', '--replace', 'main');
        expect(forced.all).toContain('Replacing the dev build of 2026-12-28T15:20:00Z: origin/main feat/x');
        expect(forced.status).toBe(0);
        expect(claims().chat).toBe('chat-b');
    });

    it('never refuses a run with no chat, and says when something else made the build it replaces', () => {
        heldBy('chat-a');
        writeFileSync(join(main, 'dist', 'Toolasha-dev.user.js'), '// @version      9.9.9.20261228152000\n');
        const run = load('', 'main');
        expect(run.all).toContain('Replacing a dev build of 2026-12-28T15:20:00Z that this script did not make');
        expect(run.status).toBe(0);
        expect(claims().chat).toBe('chat-a');
    });

    it('claims nothing when a merge conflicts', () => {
        git(main, 'switch', '-qc', 'feat/three', 'main');
        writeFileSync(join(main, 'stamp.txt'), '20261228153000');
        git(main, 'commit', '-qam', 'feat: three');
        git(main, 'switch', '-q', 'main');
        expect(load('chat-a', 'feat/two', 'feat/three').status).toBe(1);
        expect(claims()).toBe(null);
    });
});
