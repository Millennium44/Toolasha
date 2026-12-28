import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { gameClasses, listenOnUnused, readBuild, SceneError } from './serve.mjs';

let dir;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'replay-lab-'));
    mkdirSync(join(dir, 'libraries'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const main = (requires) =>
    writeFileSync(
        join(dir, 'Toolasha.user.js'),
        `// ==UserScript==\n// @version      1.2.3\n${requires.map((url) => `// @require      ${url}\n`).join('')}` +
            '// ==/UserScript==\n// @require https://example.com/not-in-the-header.js\n'
    );
const library = (name) => writeFileSync(join(dir, 'libraries', name), `/* ${name} */`);

describe('readBuild', () => {
    test('gives the files in the header’s own order, the script last', () => {
        library('toolasha-core.js');
        library('toolasha-actions.js');
        main(['https://UPDATE-THIS-URL/toolasha-core.js', 'https://UPDATE-THIS-URL/toolasha-actions.js']);
        const build = readBuild(dir);
        expect([...build.files.keys()]).toEqual([
            '/script/toolasha-core.js',
            '/script/toolasha-actions.js',
            '/script/Toolasha.user.js',
        ]);
        expect(build.version).toBe('1.2.3');
    });

    test('takes a single file as a whole build', () => {
        main([]);
        expect([...readBuild(join(dir, 'Toolasha.user.js')).files.keys()]).toEqual(['/script/Toolasha.user.js']);
    });

    test('refuses a build with a library missing', () => {
        main(['https://UPDATE-THIS-URL/toolasha-core.js']);
        expect(() => readBuild(dir)).toThrow(/toolasha-core\.js/);
    });

    test('takes an npm file from node_modules and says when its version is another one', () => {
        main(['https://cdn.jsdelivr.net/npm/chart.js@0.0.1/dist/chart.umd.js']);
        const { files, notes } = readBuild(dir);
        expect(files.get('/script/chart.umd.js')).toMatch(/chart\.js[\\/]dist[\\/]chart\.umd\.js$/);
        expect(notes).toEqual([expect.stringMatching(/^chart\.js is .+ here, the script asks for 0\.0\.1$/)]);
    });

    test('changes its hash with any one file', () => {
        library('toolasha-core.js');
        main(['https://UPDATE-THIS-URL/toolasha-core.js']);
        const { hash } = readBuild(dir);
        writeFileSync(join(dir, 'libraries', 'toolasha-core.js'), 'other');
        expect(readBuild(dir).hash).not.toBe(hash);
    });
});

describe('gameClasses', () => {
    test('puts in the hashed name, dashes included, and not that of a longer name', () => {
        const css = '.Header_totalLevelRow__9zz{}.Header_totalLevel__8L-Y{}';
        expect(gameClasses('<b class="@Header_totalLevel">', css)).toBe('<b class="Header_totalLevel__8L-Y">');
    });

    test('refuses a class the stylesheet no longer has', () => {
        expect(() => gameClasses('<b class="@Header_gone">', '.Header_here__1{}')).toThrow(/Header_gone/);
    });
});

describe('SceneError', () => {
    test('says how far the start came, and that nothing was reached when nothing was', () => {
        const status = { marks: [{ name: 'config:loaded' }], errors: ['first', 'second'], game: { heard: [] } };
        const error = new SceneError({ id: 'one' }, 'late', 'never', status);
        expect(error.message).toBe(
            'replay lab: scene one did not start: never (last mark: config:loaded; login not read; first error: first)'
        );
        expect(error.kind).toBe('late');
        expect(new SceneError({ id: 'one' }, 'late', 'never', null).message).toContain('last mark: nothing');
    });
});

describe('a port for a scene', () => {
    /** Servers that are handed these ports in turn */
    const handedOut = (ports) => {
        const made = [];
        const make = () => {
            const port = ports[made.length];
            const server = { listen: (_, __, done) => done(), address: () => ({ port }), closed: false };
            server.close = () => (server.closed = true);
            made.push(server);
            return server;
        };
        return { make, made };
    };

    test('is one no scene had: a port handed out again would bring the old database with it', async () => {
        const used = new Set([50001, 50002]);
        const { make, made } = handedOut([50001, 50002, 50003]);
        const { server, port } = await listenOnUnused(make, used);
        expect(port).toBe(50003);
        expect(server).toBe(made[2]);
        expect(made.map((one) => one.closed)).toEqual([true, true, false]);
        expect(used.has(50003)).toBe(true);
    });
});
