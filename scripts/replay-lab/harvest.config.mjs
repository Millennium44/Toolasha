/**
 * Runs DOM tests with harvest-setup.mjs added and hands back the pages they left. The suite's own config decides the
 * rest (environment, workers, plugins), so a harvested page is built exactly as its test builds it.
 *
 * As a module it gives `harvest(files, options)`; as a Vitest config it is what `harvest` starts Vitest with.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export default async () => {
    const root = process.env.REPLAY_LAB_ROOT || process.cwd();
    const { default: base } = await import(pathToFileURL(join(root, 'vitest.config.js')).href);
    const setupFiles = [...(base.test.setupFiles ?? []), join(HERE, 'harvest-setup.mjs')];
    return { ...base, root, test: { ...base.test, setupFiles, sequence: { ...base.test.sequence, hooks: 'list' } } };
};

/**
 * @param {string[]} files - Test files, relative to `root`
 * @param {Object} options
 * @param {{width: number, height: number, touch: boolean}} options.view - The screen the panels are built for
 * @param {string} options.out - Folder for the saved pages; emptied first
 * @param {string} [options.root] - Checkout (or copy of one) the tests run in
 * @param {number} [options.workers] - Fewer workers than the suite's own share, on a loaded machine
 * @returns {Promise<{pages: Array<Object>, summary: string}>} Every page, in file order, and Vitest's own last lines
 */
export async function harvest(files, { view, out, root = process.cwd(), workers = 0 }) {
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const vitest = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
    if (!existsSync(vitest)) throw new Error(`replay lab: no Vitest at ${vitest}`);
    const args = [vitest, 'run', '--config', join(HERE, 'harvest.config.mjs'), '--root', root, ...files];
    if (workers) args.push(`--maxWorkers=${workers}`);
    const env = {
        ...process.env,
        REPLAY_LAB_ROOT: resolve(root),
        REPLAY_LAB_OUT: resolve(out),
        REPLAY_LAB_VIEW: JSON.stringify(view),
        NO_COLOR: '1',
    };
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (chunk) => (log += chunk));
    child.stderr.on('data', (chunk) => (log += chunk));
    await new Promise((done, fail) => child.on('error', fail).on('close', done));
    const pages = readdirSync(out)
        .sort()
        .flatMap((name) => JSON.parse(readFileSync(join(out, name), 'utf8')));
    // Failing tests are expected here; a run that saved nothing, or whose setup broke, is not
    const broken = /replay lab: .*/.exec(log)?.[0] ?? pages.find((page) => page.error)?.error;
    if (!pages.length || broken) throw new Error(`${broken ?? 'replay lab: no page saved'}\n${log.slice(-3000)}`);
    const summary = log
        .split('\n')
        .filter((line) => /^\s*(Test Files|Tests|Duration)\s/.test(line))
        .map((line) => line.trim().replace(/\s+/g, ' '))
        .join('; ');
    return { pages, summary };
}
