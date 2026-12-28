/**
 * Runs the R4a scenes in Chrome, one page at a time, and says which panel each one really showed.
 *
 *   node scripts/replay-lab/scenes/run-a.mjs --build <dir> [--only <id part>] [--view desktop,phone] [--as <size>]
 *
 * `--as` gives each chosen scene the inputs of its sibling of that size and keeps its own expectations: every one
 * must then be refused, which is the proof that a wrong input cannot pass. `--as none` gives them no inputs at all.
 * The exit code says nothing about the build: a scene not covered is printed, and the run still ends with 0. With
 * `--as`, the lab's test of its own refusals, it ends with 1 when a wrong input passed.
 * Pictures and `results.json` go to `--out` (default the ignored `.cache/replay-lab/scenes-a`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openChrome } from '../browser-chrome.mjs';
import { openTrap, VIEWS } from '../browser-common.mjs';
import { loadGameData } from '../data/game-data.js';
import { serveScenes } from '../serve.mjs';
import { readPanel, shortfall, toLabScene } from './helpers-a.js';
import { FIRST_HALF as SCENES } from './index.js';

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const commonDir = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
const MAIN = resolve(execFileSync('git', commonDir, { cwd: ROOT, encoding: 'utf8' }).trim(), '..');

const { values: args } = parseArgs({
    options: {
        build: { type: 'string' },
        only: { type: 'string' },
        view: { type: 'string', default: 'desktop,phone' },
        as: { type: 'string' },
        out: { type: 'string', default: join(ROOT, '.cache', 'replay-lab', 'scenes-a') },
    },
});
if (!args.build) throw new Error('replay lab: --build <folder with Toolasha.user.js and libraries/>');
const cacheDir = [ROOT, MAIN].map((dir) => join(dir, '.cache', 'game-bundle')).find((dir) => existsSync(dir));
const gameData = loadGameData(MAIN) ?? loadGameData(ROOT);
if (!cacheDir || !gameData) throw new Error('replay lab: no game styles or no static game data');

/** The item sheet the cached client itself names, of the versions cached */
const client = readFileSync(join(cacheDir, 'index.html'), 'utf8').match(/static\/js\/(main\.[^"]+\.js)/)?.[1];
const used = client && existsSync(join(cacheDir, client)) ? readFileSync(join(cacheDir, client), 'utf8') : '';
const sheets = readdirSync(join(cacheDir, 'static', 'media')).filter((name) => name.startsWith('items_sprite.'));
const sprite = sheets.find((name) => used.includes(name)) ?? sheets[0];

const out = resolve(args.out);
mkdirSync(out, { recursive: true });
const wanted = args.only?.split(',');
const scenes = SCENES.filter((scene) => !wanted || wanted.some((part) => scene.id.includes(part)));
const views = args.view.split(',').map((name) => VIEWS[name]);

/** The scene with its sibling's inputs */
function swapped(scene) {
    // For a panel with one state there is no sibling to take from: give it none of its inputs
    if (args.as === 'none') return { ...scene, inputs: { size: scene.inputs.size } };
    const sibling = SCENES.find((one) => one.group === scene.group && one.inputs.size === args.as);
    if (!sibling || sibling === scene) return null;
    return { ...scene, inputs: sibling.inputs };
}

const trap = await openTrap();
const chrome = await openChrome({ scratch: out, trapPort: trap.port });
const lab = await serveScenes({ cacheDir, build: args.build });
console.log(`build ${lab.build.version} (${lab.build.hash}); game data ${gameData.path}; ${lab.build.notes}`);

/** One scene on one screen: `{reasons, seen, errors}` */
async function play(scene, view) {
    const page = await chrome.page(view);
    let open = null;
    try {
        const given = toLabScene(scene, gameData.data, { sprite });
        if (scene.asks) {
            // The script waits at its own question and never starts: that is the state to be seen
            const asked = await lab.openScene(page, given).catch((error) => error);
            if (asked.kind !== 'question') throw asked instanceof Error ? asked : new Error('no question was asked');
            open = { run: page.run, picture: page.picture, status: async () => asked.status };
        } else {
            open = await lab.openScene(page, given);
            if (!scene.unsettled) await open.settle();
        }
        const reasons = [];
        const early = await open.run(readPanel, scene.expect.root, null);
        if (early.found && !scene.standing) reasons.push('the panel was there before open()');
        for (const message of scene.inputs.messages ?? []) await open.send(message);
        await scene.open(open);
        let seen = await open.run(readPanel, scene.expect.root, scene.expect.read ?? null);
        reasons.push(...shortfall(seen, scene.expect));
        const picture = `${scene.id.replaceAll('/', '-')}-${view.name}`;
        writeFileSync(join(out, `${picture}.png`), await open.picture());
        const checks = await open.run(async (seeing) => (await import('/checks.js')).runChecks(document, seeing), {
            scene: scene.id,
            layer: 'L',
            engine: 'chrome',
            name: view.name,
            touch: view.touch,
        });
        for (const step of scene.steps ?? []) {
            if (step.view && step.view !== view.name) continue;
            await step.run(open);
            const after = await open.run(readPanel, step.expect.root, step.expect.read ?? null);
            reasons.push(...shortfall(after, step.expect).map((why) => `${step.name}: ${why}`));
            writeFileSync(join(out, `${picture}-${step.name.replace(/\W+/g, '_')}.png`), await open.picture());
        }
        const { errors, refused } = await open.status();
        return { reasons, seen, errors: errors.slice(0, 5), refused: refused.slice(0, 3), checks };
    } catch (error) {
        return { reasons: [`did not run: ${error.message}`], seen: null, errors: [], refused: [], checks: [] };
    } finally {
        await page.close();
    }
}

const results = [];
const started = Date.now();
try {
    for (const original of scenes) {
        const scene = args.as ? swapped(original) : original;
        if (!scene) continue;
        for (const view of views) {
            const result = await play(scene, view);
            results.push({ id: scene.id, view: view.name, panels: scene.panels, ...result });
            const verdict = result.reasons.length ? `NOT COVERED (${result.reasons.join('; ')})` : 'ok';
            console.log(`${scene.id} ${view.name}: ${verdict}`);
        }
    }
} finally {
    await chrome.stop();
    await trap.stop();
    await lab.stop();
}
writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 1));
const refused = results.filter((result) => result.reasons.length).length;
const seconds = Math.round((Date.now() - started) / 1000);
console.log(`${results.length} scene views, ${refused} not covered, ${seconds} s`);
process.exitCode = args.as && results.length - refused ? 1 : 0;
