/**
 * One-file copy of happy-dom for the test suite.
 *
 * Every test file that needs a DOM loads happy-dom afresh, and it is about 600 small modules: 475 ms a file, for
 * over 800 files. Packed into one file it loads in 40 ms (measured 2026-12-23, Node 24, Windows). The code is the
 * installed package's own, unchanged; class names are kept, since tests and the DOM both read `constructor.name`.
 *
 * vitest.config.js calls `happyDomBundle()` once per run. The copy is cached beside the package, named after its
 * version and this recipe, so an upgrade builds a new one. Any failure returns null and the suite runs on the
 * package as installed, only slower.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import nodeModule, { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Raise when the build options below change, or a cached copy built the old way is kept
const RECIPE = 1;

/**
 * @param {Function|null} [registerHooks] - What happy-dom-redirect.mjs needs to send workers to the copy: Node 22.15
 *   and later have it, and the repo supports 22.12
 * @returns {Promise<string|null>} Path of the packed copy, or null to use the package as installed
 */
export async function happyDomBundle(registerHooks = nodeModule.registerHooks ?? null) {
    try {
        if (typeof registerHooks !== 'function') throw new Error(`Node ${process.version} has no module.registerHooks`);
        const require = createRequire(import.meta.url);
        const manifest = require.resolve('happy-dom/package.json');
        const packageDir = dirname(manifest);
        const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
        const cacheDir = join(packageDir, '..', '.cache', 'toolasha-tests');
        const file = join(cacheDir, `happy-dom-${version}-r${RECIPE}.mjs`);
        if (existsSync(file)) return file;

        const { rolldown } = await import('rolldown');
        const bundle = await rolldown({
            input: join(packageDir, 'lib', 'index.js'),
            platform: 'node',
            logLevel: 'silent',
        });
        mkdirSync(cacheDir, { recursive: true });
        // Written aside and renamed: two runs starting together never read a half-written copy
        const partial = join(cacheDir, `.${process.pid}-${Date.now()}.mjs`);
        await bundle.write({ file: partial, format: 'esm', codeSplitting: false, keepNames: true });
        await bundle.close();
        try {
            renameSync(partial, file);
        } catch (error) {
            rmSync(partial, { force: true });
            if (!existsSync(file)) throw error; // otherwise another run finished first
        }
        return file;
    } catch (error) {
        console.warn(`[tests] happy-dom could not be packed; using it as installed (slower): ${error.message}`);
        return null;
    }
}
