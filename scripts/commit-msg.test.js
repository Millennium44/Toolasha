import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { wrapMessage } from './commit-msg-wrap.mjs';

const slash = (path) => path.replace(/\\/g, '/');
const SCRIPT = slash(resolve(import.meta.dirname, 'commit-msg.sh'));
const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

describe('wrapMessage', () => {
    it('leaves the subject alone and re-flows a long paragraph at 90', () => {
        const subject = `chore: ${words(30)}`;
        const out = wrapMessage(`${subject}\n\n${words(40)}\nshort tail\n`).split('\n');
        expect(out[0]).toBe(subject);
        expect(out.slice(2).every((line) => line.length <= 90)).toBe(true);
        expect(out.join(' ')).toContain('word39 short tail');
    });

    it('gives a long bullet a hanging indent and takes its continuation with it', () => {
        const out = wrapMessage(`chore: x\n\n- ${words(20)}\n  carried\n- second`).split('\n');
        expect(out[2].startsWith('- word0')).toBe(true);
        expect(out[3].startsWith('  word')).toBe(true);
        expect(out.at(-2)).toContain('carried');
        expect(out.at(-1)).toBe('- second');
    });

    it('does not touch short paragraphs, code, quotes or a long URL', () => {
        const message = [
            'chore: x',
            '',
            'hand wrapped',
            'on purpose',
            '',
            `    indented ${words(30)}`,
            '```',
            words(30),
            '```',
            `> ${words(30)}`,
            '',
            `https://example.invalid/${'a'.repeat(120)}`,
        ].join('\n');
        expect(wrapMessage(message)).toBe(message);
    });

    it('never starts a wrapped line with a dash, and wrapping twice changes nothing', () => {
        const once = wrapMessage(`chore: x\n\n${'a'.repeat(84)} then - a dash ${words(20)}`);
        expect(once.split('\n').some((line) => line.startsWith('- '))).toBe(false);
        expect(wrapMessage(once)).toBe(once);
    });
});

describe('commit-msg.sh', { timeout: 60000 }, () => {
    function inRepo(run) {
        const dir = slash(mkdtempSync(join(tmpdir(), 'commit-msg-')));
        const sh = (script, cwd = dir) => spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd });
        try {
            sh('git init -q -b main && git config user.email t@t && git config user.name t');
            run(dir, sh);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    it('commits a wrapped message and prints the hash', () => {
        inRepo((dir, sh) => {
            writeFileSync(join(dir, 'msg.txt'), `chore: first\n\n${words(40)}\n`);
            writeFileSync(join(dir, 'a.txt'), 'a');
            const result = sh(`git add a.txt && bash "${SCRIPT}" msg.txt --no-verify`);
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain(sh('git rev-parse HEAD').stdout.trim());
            const body = sh('git log -1 --format=%B').stdout.split('\n');
            expect(body.every((line) => line.length <= 90)).toBe(true);
        });
    });

    it('shows commitlint output and commits nothing for a refused message', () => {
        inRepo((dir, sh) => {
            writeFileSync(join(dir, 'msg.txt'), 'no type here\n');
            const result = sh(`git commit -q --allow-empty -m "chore: base" && bash "${SCRIPT}" msg.txt --allow-empty`);
            expect(result.status).not.toBe(0);
            expect(result.stdout + result.stderr).toContain('type may not be empty');
            expect(result.stderr).toContain('NOT COMMITTED');
            expect(sh('git rev-list --count HEAD').stdout.trim()).toBe('1');
        });
    });

    it('reports a failed commit', () => {
        inRepo((dir, sh) => {
            writeFileSync(join(dir, 'msg.txt'), 'chore: nothing staged\n');
            const result = sh(`git commit -q --allow-empty -m "chore: base" && bash "${SCRIPT}" msg.txt`);
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('NOT COMMITTED: git commit failed');
        });
    });

    it('uses the main checkout tools from a worktree without node_modules', () => {
        inRepo((dir, sh) => {
            mkdirSync(join(dir, 'scripts'));
            for (const name of ['commit-msg.sh', 'commit-msg-wrap.mjs']) {
                copyFileSync(resolve(import.meta.dirname, name), join(dir, 'scripts', name));
            }
            sh('git add scripts && git commit -q -m "chore: base" && git worktree add -q .claude/worktrees/w -b w');
            mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
            const stub = join(dir, 'node_modules/.bin/commitlint');
            writeFileSync(stub, '#!/usr/bin/env bash\necho main-commitlint\n');
            chmodSync(stub, 0o755);
            writeFileSync(join(dir, 'msg.txt'), 'chore: from a worktree\n');
            const result = sh(
                `bash scripts/commit-msg.sh "${dir}/msg.txt" --allow-empty`,
                `${dir}/.claude/worktrees/w`
            );
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain('main-commitlint');
            expect(sh('git log -1 --format=%s w').stdout.trim()).toBe('chore: from a worktree');
        });
    });
});
