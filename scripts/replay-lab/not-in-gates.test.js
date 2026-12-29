/**
 * The replay lab is run by hand (plan section 4.9): its flags are things to look at, and a landing must not wait on a
 * browser. This holds it out of the gates, the PR opener, the landing script and CI.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** The command and the runner, however they are spelled. The unit tests of the folder run in the suite as any do */
const RUNS_THE_LAB = /lab:replay|replay-lab[/\\]run\.mjs/;

const GATES = [
    'scripts/gates.sh',
    'scripts/gates-side.sh',
    'scripts/gates-lib.sh',
    'scripts/fast-check.sh',
    'scripts/open-pr.sh',
    'scripts/land-stack.sh',
    'scripts/gate-branch.sh',
    ...readdirSync(join(ROOT, '.github', 'workflows')).map((name) => `.github/workflows/${name}`),
];

const read = (path) => readFileSync(join(ROOT, path), 'utf8');

describe('the replay lab is in no gate', () => {
    test('a line that runs it is seen', () => {
        expect(RUNS_THE_LAB.test('npm run lab:replay -- --browser chrome')).toBe(true);
        expect(RUNS_THE_LAB.test('node scripts/replay-lab/run.mjs')).toBe(true);
        expect(RUNS_THE_LAB.test('npx eslint scripts/replay-lab/')).toBe(false);
    });

    test.each(GATES)('%s does not run it', (path) => {
        expect(read(path)).not.toMatch(RUNS_THE_LAB);
    });

    test('CI is among the files read', () => {
        expect(GATES).toContain('.github/workflows/ci.yml');
    });

    test('no other package script leads to it, so no gate can reach it by another name', () => {
        const { scripts } = JSON.parse(read('package.json'));
        expect(scripts['lab:replay']).toBe('node scripts/replay-lab/run.mjs');
        const others = Object.entries(scripts).filter(
            ([name, line]) => name !== 'lab:replay' && RUNS_THE_LAB.test(line)
        );
        expect(others).toEqual([]);
    });
});
