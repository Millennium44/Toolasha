import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dirname, 'fast-check.sh').replace(/\\/g, '/');
const entries = (n, name) => Array.from({ length: n }, (_, i) => `### ${name} ${i}\n\nText.\n`).join('\n');

/** fast-check against HEAD (no changed files) in a throwaway repo holding this changelog. */
function check(changelog) {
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
        return sh(`bash "${SCRIPT}" HEAD`);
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
