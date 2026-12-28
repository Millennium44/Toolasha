/**
 * The release bundles are written in ASCII. A made-up module goes through the plugins of the real production config;
 * built output is not read here.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { parseAst } from 'rollup/parseAst';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

process.env.BUILD_MODE = 'production';
const { default: config } = await import('../rollup.config.js');

const [library] = config;
const entrypoint = config.at(-1);

const NOT_ASCII = /[^\x00-\x7e]/g;
const found = (text) => [...new Set(text.match(NOT_ASCII) ?? [])];

// The fixtures hold the characters themselves, as the sources do; the escapes here are resolved before writing.
const SHARED = `
const dash = '\u2014';
const arrows = '\u2192 \u00d7 \u00e9 \u00ff \u0100';
const emoji = '\u{1F600}\u{1F468}\u200D\u{1F469}';
const separators = 'a\u2028b\u2029c';
const controls = 'd\u007fe';
const lone = '\\uD800';
const template = ${'`'}x\u2014\${dash}\u{1F600}
next \u2581\u2588${'`'};
const inClass = /[\u2014\u2192\u00e9]+/g;
const astral = /[\u{1F600}]/u;
const halves = /[\u{1F600}]/g;
const keys = { '\u00e9': 1, 'k\u2014': 2 };
const out = {
    dash,
    arrows,
    emoji,
    separators,
    controls,
    lone,
    template,
    replaced: 'a\u2014\u2192\u00e9b'.replace(inClass, '-'),
    astral: astral.test(emoji),
    halves: '\u{1F600}'.match(halves).length,
    keys: Object.entries(keys),
};
`;

const EXPECTED = {
    dash: '\u2014',
    arrows: '\u2192 \u00d7 \u00e9 \u00ff \u0100',
    emoji: '\u{1F600}\u{1F468}\u200D\u{1F469}',
    separators: 'a\u2028b\u2029c',
    controls: 'd\u007fe',
    lone: '\uD800',
    template: 'x\u2014\u2014\u{1F600}\nnext \u2581\u2588',
    replaced: 'a-b',
    astral: true,
    halves: 2,
    keys: [
        ['\u00e9', 1],
        ['k\u2014', 2],
    ],
};

let dir;

async function build({ plugins }, files, output = {}) {
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
    const bundle = await rollup({ input: join(dir, 'entry.js'), plugins });
    const { output: chunks } = await bundle.generate({ format: 'iife', name: 'Lib', ...output });
    await bundle.close();
    return chunks[0].code;
}

const evaluate = (code) => new Function(`${code}\n; return Lib;`)();

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ascii-bundles-'));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe('release bundles are ASCII', () => {
    test('a library and the worker source inside it hold nothing past U+007E and evaluate to the same strings', async () => {
        const code = await build(library, {
            'worker.js': `${SHARED}\nself.result = out;\n`,
            'entry.js': `import workerSource from './worker.js?worker';\n${SHARED}\nexport default { out, workerSource };\n`,
        });
        expect(found(code)).toEqual([]);

        const lib = evaluate(code);
        expect(lib.out).toStrictEqual(EXPECTED);

        // The worker is started from this string: it is ASCII as held, not only as written
        expect(found(lib.workerSource)).toEqual([]);
        const self = {};
        new Function('self', lib.workerSource)(self);
        expect(self.result).toStrictEqual(EXPECTED);
    });

    test('the entry keeps its userscript header byte for byte and is ASCII after it', async () => {
        const header = await readFile(new URL('../library-headers/entrypoint.txt', import.meta.url), 'utf8');
        const code = await build(entrypoint, { 'entry.js': `${SHARED}\nexport default out;\n` });

        const kept = header.trimEnd();
        expect(code.startsWith(kept)).toBe(true);
        expect(found(code.slice(kept.length))).toEqual([]);
    });

    test('a tagged template keeps its raw text, which escaping would change', async () => {
        const code = await build(library, {
            'entry.js': 'export default String.raw`\u4e0a\u5348|\\d`;\n',
        });
        expect(evaluate(code)).toBe('\u4e0a\u5348|\\d');
    });
});

/**
 * Tagged templates whose raw text holds a character past U+007E. Terser writes raw text as it is, so
 * `ascii_only` cannot escape it: write such a string as a plain literal.
 */
function taggedRawNotAscii(source) {
    const hits = [];
    const visit = (node) => {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!node || typeof node !== 'object') return;
        if (node.type === 'TaggedTemplateExpression') {
            for (const { value } of node.quasi.quasis) {
                if (found(value.raw).length) hits.push(value.raw);
            }
        }
        Object.values(node).forEach(visit);
    };
    visit(parseAst(source));
    return hits;
}

describe('no source can put non-ASCII past ascii_only', () => {
    test('the scan sees a String.raw and any other tag, and leaves escapes and interpolated strings alone', () => {
        expect(taggedRawNotAscii('const a = String.raw`\u4e0a|\\d`;')).toHaveLength(1);
        expect(taggedRawNotAscii('function f() { return [css`a ${1} \u2014`]; }')).toHaveLength(1);
        expect(taggedRawNotAscii("const a = String.raw`\\u4e0a ${'\u4e0a'}`; const b = `\u4e0a`;")).toEqual([]);
        expect(taggedRawNotAscii('')).toEqual([]);
    });

    test('no tagged template in src/ holds non-ASCII raw text', async () => {
        const src = fileURLToPath(new URL('../src', import.meta.url));
        const files = (await readdir(src, { recursive: true })).filter(
            (name) => name.endsWith('.js') && !name.endsWith('.test.js')
        );
        expect(files.length).toBeGreaterThan(100);

        const offenders = [];
        for (const name of files) {
            const text = await readFile(join(src, name), 'utf8');
            if (taggedRawNotAscii(text).length) offenders.push(name.replaceAll('\\', '/'));
        }
        expect(offenders).toEqual([]);
    });
});
