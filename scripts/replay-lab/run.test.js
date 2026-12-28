import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { chooseScenes, foldersOf, loadScenes, openBefore, sumOf } from './run.mjs';

let dir;
const scene = (id, more = '') =>
    `{ id: '${id}', folder: '${id.split('/')[0]}', inputs: () => ({}), open: async () => {}${more} }`;

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'replay-scenes-'));
    const write = (name, text) => writeFileSync(join(dir, name), text);
    write('a.js', `export default [${scene('a/one')}, ${scene('a/two')}, ${scene('a/one')}];`);
    write('b.js', `export default [{ id: 'b/data', folder: 'b', inputs: { size: 'normal' }, open: async () => {} }];`);
    write('helpers.js', 'export const toLabScene = () => ({}); export const family = () => [];');
    write('bad-shape.js', `export default { id: 'x' };`);
    write('half.js', `export default [{ id: 'h/half' }];`);
    write('throws.js', `throw new Error('made-up');`);
    write('tool.mjs', `throw new Error('a script in the folder must not run');`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('loadScenes', () => {
    test('takes the lists, leaves helpers and scripts alone, and names every scene it cannot take', async () => {
        const { scenes, problems, helpers } = await loadScenes(dir);
        expect(scenes.map((s) => s.id)).toEqual(['a/one', 'a/two', 'b/data']);
        expect(problems.map((p) => p.scene).sort()).toEqual(['a/one', 'bad-shape.js', 'h/half', 'throws.js']);
        expect(problems.find((p) => p.scene === 'throws.js').reason).toContain('made-up');
        expect(typeof helpers.toLabScene).toBe('function');
    });

    test('a folder that is not there holds no scene', async () => {
        expect(await loadScenes(join(dir, 'none'))).toMatchObject({ scenes: [], problems: [] });
    });
});

describe('chooseScenes', () => {
    const all = [
        { id: 'a/one', folder: 'a' },
        { id: 'a/one-more', folder: 'a' },
        { id: 'b/one', folder: 'b' },
    ];
    const ids = (asked) => chooseScenes(all, asked).map((s) => s.id);

    test('by folder, by id, by a part of one', () => {
        expect(ids({})).toHaveLength(3);
        expect(ids({ folder: 'b' })).toEqual(['b/one']);
        expect(ids({ scene: 'a/one' })).toEqual(['a/one']);
        expect(ids({ scene: 'one' })).toHaveLength(3);
        expect(ids({ scene: 'one', folder: 'a' })).toHaveLength(2);
        expect(ids({ scene: 'nope' })).toEqual([]);
    });

    test('several folders, by commas', () => {
        expect(ids({ folder: 'a,b' })).toHaveLength(3);
        expect(ids({ folder: 'a,nope' })).toHaveLength(2);
        expect(ids({ folder: 'nope' })).toEqual([]);
    });
});

describe('foldersOf', () => {
    const sources = new Map([
        ['src/features/market/a.js', "import x from '../../utils/shared.js';"],
        ['src/features/tasks/b.js', "import x from '../../utils/shared.js';"],
        ['src/features/sync/c.js', "import x from '../../utils/shared.js';"],
        ['src/utils/other.js', "import x from './shared.js';"],
    ]);
    const of = (...files) => foldersOf(files, ['market', 'tasks'], sources);

    test('a feature file is its folder, once', () => {
        expect(of('src/features/tasks/b.js', 'src/features/market/a.js', 'src/features/market/deep/d.js')).toEqual({
            folders: ['market', 'tasks'],
            left: [],
        });
    });

    test('tests, notes and scripts change no panel', () => {
        expect(
            of('src/features/market/a.test.js', 'CHANGELOG.md', 'scripts/x.mjs', 'src/__fixtures__/wire/m.js')
        ).toEqual({ folders: [], left: [] });
    });

    test('a shared file, a folder without scenes and the build itself are named, never passed over', () => {
        expect(of('src/utils/shared.js', 'src/features/market/a.js').left).toEqual([
            'src/utils/shared.js (also used in tasks)',
        ]);
        expect(of('src/features/sync/c.js', 'src/entrypoint.js', 'rollup.config.js').left).toEqual([
            'src/features/sync/c.js',
            'src/entrypoint.js',
            'rollup.config.js',
        ]);
    });
});

describe('the before side, kept', () => {
    const result = (more = {}) => ({
        opened: true,
        failures: [],
        notes: ['n'],
        times: {},
        phases: [
            { name: 'open', picture: Buffer.from('one'), rows: [{ check: 'C1' }] },
            { name: 'a step', picture: Buffer.from('two'), rows: [] },
        ],
        ...more,
    });

    test('comes back as it was drawn, by its own name and commit', () => {
        const store = join(dir, 'store');
        openBefore(store, 'k1').write('Chrome/1|phone|a/one', result());
        expect(openBefore(store, 'k1').read('Chrome/1|phone|a/one')).toEqual(result());
        for (const name of ['Chrome/2|phone|a/one', 'Chrome/1|desktop|a/one', 'Chrome/1|phone|a/two']) {
            expect(openBefore(store, 'k1').read(name)).toBeNull();
        }
        expect(openBefore(store, 'k2').read('Chrome/1|phone|a/one')).toBeNull();
    });

    test.each([
        ['failed', { failures: [{ phase: 'open', reason: 'late' }] }],
        ['did not open', { opened: false, phases: [] }],
    ])('one that %s is not kept: it is drawn again', (_, wrong) => {
        const before = openBefore(join(dir, 'store'), 'bad');
        before.write('x', result(wrong));
        expect(before.read('x')).toBeNull();
    });

    test('pictures without their result, from a run stopped on the way, count as nothing', () => {
        const store = join(dir, 'store');
        mkdirSync(join(store, 'before', 'k3', 'x'), { recursive: true });
        writeFileSync(join(store, 'before', 'k3', 'x', '0.png'), 'one');
        expect(openBefore(store, 'k3').read('x')).toBeNull();
        expect(existsSync(join(store, 'before', 'k3', 'x', '0.png'))).toBe(true);
    });

    test('its key moves with any file it was drawn with, by content and name, and not with a test', () => {
        const folder = join(dir, 'lab');
        mkdirSync(join(folder, 'deep'), { recursive: true });
        const write = (name, text) => writeFileSync(join(folder, name), text);
        write('checks.js', 'one');
        write('deep/scene.js', 'two');
        const sums = [sumOf([folder])];
        write('checks.test.js', 'a test');
        expect(sumOf([folder, join(dir, 'not-there')])).toBe(sums[0]);
        write('checks.js', 'changed');
        sums.push(sumOf([folder]));
        write('deep/scene.js', 'changed');
        sums.push(sumOf([folder]));
        write('deep/new.js', '');
        sums.push(sumOf([folder]));
        expect(new Set(sums).size).toBe(4);
    });
});
