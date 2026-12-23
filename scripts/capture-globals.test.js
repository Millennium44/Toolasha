import { readFileSync } from 'fs';
import { rollup } from 'rollup';
import terser from '@rollup/plugin-terser';
import { describe, expect, test } from 'vitest';
import captureGlobalsPlugin, { CAPTURED_GLOBALS } from './capture-globals.js';

/** Bundle one virtual module as the real builds do. */
async function bundle(source, { output = {}, plugins = [] } = {}) {
    const build = await rollup({
        input: 'entry',
        plugins: [{ name: 'virtual', resolveId: (id) => id, load: () => source }, ...plugins, captureGlobalsPlugin()],
    });
    const { output: chunks } = await build.generate({ format: 'iife', name: 'Lib', ...output });
    return chunks[0].code;
}

/** Run code behind a scope object that counts each global looked up, as a userscript manager's sandbox does. */
function runCounted(code, globals = {}) {
    const lookups = {};
    const scope = new Proxy(globals, {
        has: (target, key) => {
            if (typeof key === 'string') lookups[key] = (lookups[key] || 0) + 1;
            return key in target;
        },
    });
    const result = new Function('scope', `with (scope) { ${code}\n; return typeof Lib === 'undefined' ? null : Lib; }`)(
        scope
    );
    return { result, lookups };
}

const LOOP = `
    export function sum(n) {
        let total = 0;
        for (let i = 0; i < n; i++) if (i !== undefined) total += Math.max(i, 0);
        return total;
    }
    export const same = { Math, Object, Array, Map };
    export const nothing = undefined;
`;

describe('built-ins captured once per bundle', () => {
    test.each([
        ['plain', {}],
        ['minified', { plugins: [terser()] }],
    ])('%s: a loop looks nothing up in the sandbox scope, and gets the same objects', async (_, options) => {
        const { result, lookups } = runCounted(await bundle(LOOP, options));
        const before = { ...lookups };
        expect(result.sum(1000)).toBe(499500);
        expect(lookups).toEqual(before);
        expect(lookups.Math).toBeLessThanOrEqual(2);
        expect(result.same.Math).toBe(Math);
        expect(result.same.Object).toBe(Object);
        expect(result.same.Map).toBe(Map);
        expect(result.nothing).toBe(void 0);
    });

    test('takes the value the sandbox gives a name, not the page copy', async () => {
        const own = { max: () => 7 };
        const { result } = runCounted(await bundle('export const value = Math.max(1, 2);'), { Math: own });
        expect(result.value).toBe(7);
    });

    test('the header stays first and the library keeps its name', async () => {
        const code = await bundle(LOOP, { output: { banner: '// ==UserScript==\n// @name x\n// ==/UserScript==' } });
        expect(code.startsWith('// ==UserScript==\n// @name x\n// ==/UserScript==')).toBe(true);
        expect(code).toMatch(/\bvar Lib = \(function\(Math,/);
    });

    test('a bundle with nothing to export is wrapped too, and one of another shape is refused', async () => {
        expect(await bundle('console.log(Math.PI);', { output: { name: undefined } })).toContain('(function(Math,');
        await expect(bundle('export const a = 1;', { output: { format: 'es' } })).rejects.toThrow('captureGlobals');
    });

    test('nothing that is replaced while the page runs is captured', () => {
        const replaced = ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame'];
        replaced.push('MutationObserver', 'WebSocket', 'MessageEvent', 'fetch', 'XMLHttpRequest', 'localStorage');
        expect(CAPTURED_GLOBALS.filter((name) => replaced.includes(name))).toEqual([]);
        expect(new Set(CAPTURED_GLOBALS).size).toBe(CAPTURED_GLOBALS.length);
    });

    test('every bundle the config builds has it, after terser', () => {
        const config = readFileSync(new URL('../rollup.config.js', import.meta.url), 'utf8');
        // The dev build, the libraries and the entrypoint
        expect(config.match(/captureGlobalsPlugin\(\)/g)).toHaveLength(3);
        expect(config).not.toMatch(/captureGlobalsPlugin\(\),\s*terser/);
    });
});
