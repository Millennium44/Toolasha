import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import githubOnlyFiles from '../vitest.github-only.js';
import { importsOf, leftOut, missedBy } from './github-only.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const [NOISE] = githubOnlyFiles;
const sorted = (files) => [...files].sort();

// Listed before the branch that creates it has landed. Integrator: once this file is on main, make this an empty list,
// or a later rename of the file would go unnoticed.
const NOT_LANDED_YET = ['src/features/combat-sim/leveling-route-combat.engine.test.js'];

describe('vitest.github-only.js', () => {
    it('names only files that exist', () => {
        const missing = githubOnlyFiles.filter((file) => !existsSync(resolve(ROOT, file)));
        expect(missing.filter((file) => !NOT_LANDED_YET.includes(file))).toEqual([]);
    });
});

describe('leftOut', () => {
    const others = githubOnlyFiles.filter((file) => file !== NOISE);
    it.each([
        ['a full local run', ['run'], {}, githubOnlyFiles],
        ['a folder', ['run', 'src/features/combat'], {}, githubOnlyFiles],
        ['another file of the same module', ['run', 'labyrinth-run-sim.test.js'], {}, githubOnlyFiles],
        ['a part of its name', ['run', 'labyrinth-run-sim'], {}, githubOnlyFiles],
        ['CI', ['run', '--shard=1/4'], { CI: 'true' }, []],
        ['the release run', ['run'], { GATES_TESTS: 'local' }, []],
        ['the gates on GitHub', ['run'], { GATES_TESTS: 'github' }, githubOnlyFiles],
        ['its path', ['run', NOISE], {}, others],
        ['its path on Windows, with a line', ['run', `.\\${NOISE.replaceAll('/', '\\')}:12`], {}, others],
        ['its absolute path', ['related', '--run', `C:/x/${NOISE}`], {}, others],
        ['its bare name', ['run', 'labyrinth-run-sim.noise.test.js'], {}, others],
    ])('%s', (_, words, env, expected) => {
        expect(leftOut({ files: githubOnlyFiles, words, env })).toEqual(expected);
    });
});

describe('missedBy', () => {
    const there = githubOnlyFiles.filter((file) => existsSync(resolve(ROOT, file)));
    // A module the noise test reaches only through another one
    const far = importsOf(resolve(ROOT, 'src/features/combat/labyrinth-run-sim.js'))[0];
    it.each([
        ['a full run', ['run'], there],
        ['a folder', ['run', 'src/features/combat/'], there.filter((file) => file.startsWith('src/features/combat/'))],
        ['a file of its own', ['run', 'src/utils/formatters.test.js'], []],
        ['related to something else', ['related', '--run', 'scripts/claim.mjs'], []],
    ])('%s', (_, words, expected) => {
        expect(sorted(missedBy(githubOnlyFiles, words, ROOT))).toEqual(sorted(expected));
    });

    it('follows the imports of a file given to related', () => {
        expect(existsSync(far)).toBe(true);
        expect(importsOf(resolve(ROOT, NOISE))).not.toContain(far);
        expect(missedBy(githubOnlyFiles, ['related', '--run', far], ROOT)).toContain(NOISE);
    });
});

it('ci.yml fetches the old build that a saved-data test reads from git', () => {
    const test = readFileSync(resolve(ROOT, 'src/features/combat/labyrinth-run-ledger.summary.test.js'), 'utf8');
    const build = /^const OLD_BUILD = '([0-9a-f]{40})';/m.exec(test)[1];
    const ci = readFileSync(resolve(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain(`run: git fetch --depth=1 origin ${build}`);
});

it('only ci.yml runs on the temporary branch of the gates (scripts/github-suite.sh)', () => {
    const dir = resolve(ROOT, '.github/workflows');
    const onPush = readdirSync(dir).flatMap((name) => {
        const text = readFileSync(join(dir, name), 'utf8')
            .replace(/\r/g, '')
            .replace(/^\s*#.*\n/gm, '');
        const branches = /^ +push:\n +branches: (\[.*\])$/m.exec(text)?.[1];
        return /^ +push:/m.test(text) ? [[name, branches]] : [];
    });
    expect(onPush).toEqual([
        ['ci.yml', "[main, 'gate/**']"],
        ['release.yml', '[main]'],
    ]);
});
