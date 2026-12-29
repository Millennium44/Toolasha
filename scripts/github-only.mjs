/**
 * Which of the GitHub-only test files (vitest.github-only.js) a Vitest run leaves out, and the line that says so.
 */
import fs from 'node:fs';
import path from 'node:path';

const COMMANDS = new Set(['run', 'related', 'watch', 'dev', 'bench', 'list']);
const slashes = (text) => text.replace(/\\/g, '/').replace(/^\.\//, '');

/** Whether a command-line word is this file: its path from the root, a longer path to it, or its bare name. */
function names(word, file) {
    const given = slashes(word).replace(/:\d+$/, '');
    if (!given.endsWith('.test.js')) return false;
    return given === file || given.endsWith(`/${file}`) || file.endsWith(`/${given}`);
}

/**
 * The files to leave out of this run.
 * @param {Object} run
 * @param {string[]} run.files - vitest.github-only.js
 * @param {string[]} run.words - The words after `vitest` on the command line
 * @param {Object} run.env - The environment
 * @returns {string[]}
 */
export function leftOut({ files, words, env }) {
    if ((env.CI && env.CI !== 'false') || env.GATES_TESTS === 'local') return [];
    return files.filter((file) => !words.some((word) => names(word, file)));
}

/** The files a module imports by relative path, as absolute paths. */
export function importsOf(file) {
    let code;
    try {
        code = fs.readFileSync(file, 'utf8');
    } catch {
        return [];
    }
    return [...code.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)].map(([, spec]) =>
        path.resolve(path.dirname(file), spec.split('?')[0])
    );
}

/** Whether `file` imports one of `sources` (absolute paths), directly or through other modules. */
function reaches(file, sources) {
    const seen = new Set([path.resolve(file)]);
    for (const at of seen) {
        if (sources.has(at)) return true;
        for (const next of importsOf(at)) seen.add(next);
    }
    return false;
}

/**
 * The left-out files this run would have run: all of them for a full run, those a filter matches, or those that reach
 * a file given to `vitest related`.
 * @param {string[]} files - What `leftOut` gave
 * @param {string[]} words - The words after `vitest` on the command line
 * @param {string} root - The checkout
 * @returns {string[]}
 */
export function missedBy(files, words, root) {
    const given = words.filter((word) => !word.startsWith('-') && !COMMANDS.has(word));
    if (words.includes('related')) {
        const sources = new Set(given.map((word) => path.resolve(root, word)));
        return files.filter((file) => reaches(path.join(root, file), sources));
    }
    const there = files.filter((file) => fs.existsSync(path.join(root, file)));
    return given.length === 0 ? there : there.filter((file) => given.some((word) => file.includes(slashes(word))));
}

/**
 * What vitest.config.js excludes, after printing one line when this run would otherwise have run some of it.
 * @param {string[]} files - vitest.github-only.js
 * @param {string} root - The checkout
 * @returns {string[]}
 */
export function githubOnlyExcludes(files, root) {
    const words = process.argv.slice(2);
    const out = leftOut({ files, words, env: process.env });
    const missed = out.length > 0 ? missedBy(out, words, root) : [];
    if (missed.length > 0) {
        // stderr: a JSON report may be going to stdout
        console.warn(`[github-only] left to GitHub (name a file or set GATES_TESTS=local): ${missed.join(', ')}`);
    }
    return out;
}
