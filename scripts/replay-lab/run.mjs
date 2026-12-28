/**
 * The replay lab, a picture tool with no verdict (README.md): scenes in `scenes/`, on this checkout's build and on
 * another one, and one local contact sheet in `.cache/replay-lab/run-<time>/index.html`, with the same in
 * `results.json`.
 *
 *     npm run lab:replay -- --changed                       the folders this branch touches: the everyday run
 *     npm run lab:replay -- --browser both --views all      everything, about two hours
 *
 *     --changed                  the scene folders of the files changed since `--against`
 *     --folder <a,b> --scene <id, or a part of one>
 *     --browser chrome|firefox|both        chrome
 *     --views desktop,phone,narrow,landscape|all        desktop,phone
 *     --against <ref or build folder>      where this branch left main
 *     --current <ref or build folder>      this checkout as it stands
 *     --fresh                    draw the before side again, whatever is kept of it
 *     --scenes <dir>
 *     --help
 *
 * The before side is kept in `.cache/replay-lab/before/` by its commit, and is only built and drawn once: a second run on
 * a branch draws the after side alone. `beforeKey` says what else has to be the same for it to be used.
 *
 * A flag, "worth a look" where a person reads it, never blocks anything: the exit code is 0 unless the lab itself
 * broke. It is in no gate (`not-in-gates.test.js`), builds into the run's own folder and never into a `dist/`.
 *
 * A scene file is `scenes/<name>.js` whose default export is a list of scenes `{id, folder, panels, inputs, open, steps}`.
 * `inputs` is either a function `(gameData) => openScene's scene`, or plain data for a `toLabScene` that a file beside it
 * exports (with `readPanel` and `shortfall` to judge the scene's `expect`).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants, setPriority } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { openChrome } from './browser-chrome.mjs';
import { gameStyles, openTrap, VIEWS } from './browser-common.mjs';
import { openFirefox } from './browser-firefox.mjs';
import { coverage, readSources } from './coverage.mjs';
import { loadGameData } from './data/game-data.js';
import { freshness } from './freshness.mjs';
import { serveScenes } from './serve.mjs';
import { flagKey, knownProblems, pictureDiff, placeOf, PROOF, renderSheet, sortFlags } from './sheet.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '../..');

/** Text a panel must show before a scene counts: more than a title and its close button */
export const MIN_LETTERS = 25;

/** Run folders kept, plan section 10 */
const KEPT_RUNS = 5;

/** Commits whose before side is kept */
const KEPT_BEFORE = 3;

export const BROWSERS = { chrome: openChrome, firefox: openFirefox };

export const HELP = `npm run lab:replay -- --changed     the everyday run: the scene folders this branch touches

  --changed                        the scene folders of the files changed since --against
  --folder <a,b>                   scene folders by name
  --scene <id>                     one scene, or every scene with this in its id
  --browser chrome|firefox|both    chrome
  --views <a,b>|all                desktop,phone (also narrow, landscape)
  --against <ref or build folder>  where this branch left main
  --current <ref or build folder>  this checkout as it stands
  --fresh                          draw the before side again, whatever is kept of it
  --scenes <dir>                   scene files from another folder

The exit code is 0 unless the lab itself broke: it says nothing about a build.
${PROOF.join('\n')}`;

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

// ---- Scenes ----

/**
 * @param {string} dir - Folder of scene files
 * @returns {Promise<{scenes: Object[], problems: Array<{scene: string, reason: string}>, helpers: Object}>} Every
 *   scene, or why it cannot be one. A file without a default list is a helper.
 */
export async function loadScenes(dir) {
    const problems = [];
    const helpers = {};
    const found = [];
    const names = existsSync(dir) ? readdirSync(dir).sort() : [];
    for (const name of names.filter((n) => n.endsWith('.js') && !n.endsWith('.test.js'))) {
        let module;
        try {
            module = await import(pathToFileURL(join(dir, name)).href);
        } catch (error) {
            problems.push({ scene: name, reason: `the file did not load: ${error.message}` });
            continue;
        }
        for (const key of ['toLabScene', 'readPanel', 'shortfall']) if (module[key]) helpers[key] ??= module[key];
        if (module.default === undefined) continue;
        if (!Array.isArray(module.default)) {
            problems.push({ scene: name, reason: 'the default export is not a list of scenes' });
            continue;
        }
        for (const scene of module.default) found.push({ scene, name });
    }
    const scenes = [];
    const seen = new Set();
    for (const { scene, name } of found) {
        const id = scene?.id ?? `${name} (no id)`;
        const inputs = typeof scene?.inputs;
        let reason = null;
        if (!scene?.id || !scene.folder || typeof scene.open !== 'function')
            reason = 'needs an id, a folder and open()';
        else if (inputs !== 'function' && inputs !== 'object') reason = 'has no inputs';
        else if (inputs === 'object' && !helpers.toLabScene)
            reason = 'its inputs are data, and no file exports toLabScene';
        else if (seen.has(id)) reason = 'two scenes carry this id';
        if (reason) problems.push({ scene: id, reason });
        else scenes.push(scene);
        seen.add(id);
    }
    return { scenes, problems, helpers };
}

/** `--scene` takes an id, or a part of one when no id is exactly that; `--folder` one name or several, by commas */
export function chooseScenes(scenes, { scene, folder } = {}) {
    const folders = folder?.split(',');
    const inFolder = folders ? scenes.filter((one) => folders.includes(one.folder)) : scenes;
    if (!scene) return inFolder;
    const exact = inFolder.filter((one) => one.id === scene);
    return exact.length ? exact : inFolder.filter((one) => one.id.includes(scene));
}

/**
 * The scene folders to draw for a change, and what of the change they do not draw.
 *
 * A file under `src/features/<name>/` belongs to that folder's scenes. A shared one (`src/utils`, `src/core`) is drawn by
 * half the script: it is not guessed at but named, with the folders that import it, for the reader to add by hand.
 *
 * @param {string[]} files - Changed paths from the checkout's root
 * @param {string[]} folders - Folders that have scenes
 * @param {Map<string, string>} sources - From `readSources`
 * @returns {{folders: string[], left: string[]}}
 */
export function foldersOf(files, folders, sources) {
    const has = (path) => folders.includes(path.match(/^src\/features\/([^/]+)\//)?.[1]);
    const scripts = files.filter(
        (path) => /^(src|library-headers)\/|^rollup\.config\.js$/.test(path) && !/\.test\.js$/.test(path)
    );
    const drawn = new Set(scripts.filter(has).map((path) => path.split('/')[2]));
    const left = scripts
        .filter((path) => !has(path) && !path.startsWith('src/__fixtures__/'))
        .map((path) => {
            const users = [...sources]
                .filter(([, source]) => source.includes(`/${basename(path)}'`))
                .map(([user]) => user.match(/^src\/features\/([^/]+)\//)?.[1]);
            const used = [...new Set(users.filter((user) => folders.includes(user) && !drawn.has(user)))].sort();
            return used.length ? `${path} (also used in ${used.join(',')})` : path;
        });
    return { folders: [...drawn].sort(), left };
}

// ---- Builds ----

/** Runs in a process of its own: the production build of `root`, written to `out` instead of its `dist/` */
async function buildInto(root, out) {
    process.env.BUILD_MODE = 'production';
    process.chdir(root);
    const from = createRequire(join(root, 'package.json'));
    const { rollup } = await import(pathToFileURL(from.resolve('rollup')).href);
    const { default: configs } = await import(pathToFileURL(join(root, 'rollup.config.js')).href);
    for (const config of [configs].flat()) {
        const bundle = await rollup({ ...config, onwarn: () => {} });
        for (const output of [config.output].flat()) {
            const inDist = relative(join(root, 'dist'), resolve(root, output.file));
            if (inDist.startsWith('..')) throw new Error(`replay lab: the build writes outside dist: ${output.file}`);
            await bundle.write({ ...output, file: join(out, inDist) });
        }
        await bundle.close();
    }
}

export function build(root, out) {
    const started = Date.now();
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--build', root, out], {
        encoding: 'utf8',
        maxBuffer: 1 << 26,
    });
    if (child.status !== 0) throw new Error(`replay lab: the build of ${root} failed\n${child.stderr.slice(-3000)}`);
    console.log(`built ${root} in ${Math.round((Date.now() - started) / 1000)} s`);
}

/**
 * What `--current` or `--against` names: a build folder as it is, or a git ref.
 * @returns {{path?: string, sha?: string, label: string}}
 */
function whichBuild(asked) {
    const path = resolve(asked);
    if (existsSync(path) && (path.endsWith('.js') || existsSync(join(path, 'Toolasha.user.js')))) {
        return { path, label: `build ${asked}` };
    }
    try {
        const sha = git('rev-parse', '--verify', '--quiet', `${asked}^{commit}`);
        return { sha, label: sha.startsWith(asked) ? sha.slice(0, 9) : `${asked} ${sha.slice(0, 9)}` };
    } catch {
        throw new Error(`replay lab: ${asked} is neither a build folder nor a git ref`);
    }
}

/** The folder of a build: a ref is built in a worktree of its own, removed afterwards */
function buildOf({ path, sha }, run, name) {
    if (path) return path;
    const out = join(run, 'build', name);
    if (!sha) {
        build(ROOT, out);
        return out;
    }
    const tree = join(run, `tree-${name}`);
    git('worktree', 'add', '--detach', tree, sha);
    try {
        build(tree, out);
    } finally {
        git('worktree', 'remove', '--force', tree);
    }
    return out;
}

/** The files changed between two builds that are commits, or up to this checkout as it stands, new files included */
function changedFiles(against, current) {
    if (!against.sha || current.path) throw new Error('replay lab: --changed compares commits, not build folders');
    const files = git('diff', '--name-only', against.sha, ...(current.sha ? [current.sha] : [])).split('\n');
    if (!current.sha) files.push(...git('ls-files', '--others', '--exclude-standard', 'src').split('\n'));
    return files.filter(Boolean);
}

// ---- The before side, kept ----

/** One sum over files, by name and content; folders are read through, tests left out */
export function sumOf(paths) {
    const sum = createHash('sha1');
    const add = (path) => {
        if (/\.test\.js$/.test(path) || !existsSync(path)) return;
        if (statSync(path).isDirectory()) {
            for (const name of readdirSync(path).sort()) add(join(path, name));
        } else sum.update(basename(path)).update('\0').update(readFileSync(path)).update('\0');
    };
    paths.forEach(add);
    return sum.digest('hex').slice(0, 12);
}

/** What was drawn stands for another run only with the same script, lab, scenes, game styles and game data */
const beforeKey = ({ sha, scenes, cacheDir, gameData }) => {
    const lab = ['checks.js', 'page.html', 'stand-in.js', 'serve.mjs', 'run.mjs', 'data', 'browser-common.mjs'];
    const drivers = ['browser-chrome.mjs', 'browser-firefox.mjs'];
    const own = [...lab, ...drivers].map((name) => join(HERE, name));
    const wire = join(ROOT, 'src', '__fixtures__', 'wire');
    const styles = gameStyles(cacheDir).map((name) => join(cacheDir, name));
    return `${sha.slice(0, 12)}-${sumOf([...own, scenes, wire, join(cacheDir, 'index.html'), ...styles, gameData])}`;
};

/** One folder per commit, one folder in it per browser version, screen and scene. */
export function openBefore(store, key) {
    const folder = join(store, 'before', key);
    const place = (name) => join(folder, name.replace(/[^\w.-]+/g, '-'));
    return {
        read(name) {
            const file = join(place(name), 'result.json');
            if (!existsSync(file)) return null;
            const result = JSON.parse(readFileSync(file, 'utf8'));
            for (const phase of result.phases) phase.picture = readFileSync(join(place(name), phase.picture));
            return result;
        },
        /** Not one that failed: the reason may have been the moment's, and it is tried again */
        write(name, result) {
            if (result.failures.length || !result.opened) return;
            mkdirSync(place(name), { recursive: true });
            const phases = result.phases.map((phase, i) => {
                writeFileSync(join(place(name), `${i}.png`), phase.picture);
                return { ...phase, picture: `${i}.png` };
            });
            // Last: a run that is stopped on the way leaves pictures without it, which count as nothing
            writeFileSync(join(place(name), 'result.json'), JSON.stringify({ ...result, phases }));
        },
    };
}

function pruneBefore(store, key) {
    const folder = join(store, 'before');
    if (!existsSync(folder)) return;
    const age = (name) => (name === key ? Infinity : statSync(join(folder, name)).mtimeMs);
    const names = readdirSync(folder).sort((a, b) => age(b) - age(a));
    for (const name of names.slice(KEPT_BEFORE)) rmSync(join(folder, name), { recursive: true, force: true });
}

// ---- One scene on one screen ----

/**
 * Runs in the page. The game's background is an SVG with moving stars, timed by the real clock, which no page style
 * can stop: two pictures of one build would differ. A plain layer of the same color stands in its place.
 */
function stillBackground() {
    const style = document.createElement('style');
    style.textContent =
        '[class*="GamePage_gamePage__"]{background-image:linear-gradient(var(--color-background-game,#14151f),var(--color-background-game,#14151f))!important}';
    document.head.appendChild(style);
}

/** Runs in the page: what the panel of a scene shows */
function readRoot({ root, popup }) {
    const doc = popup ? window.replayLabPopup?.document : document;
    const el = [...(doc?.querySelectorAll(root) ?? [])].find(
        (one) => one.checkVisibility() && one.getBoundingClientRect().width > 0
    );
    if (!el) return { found: false, text: '' };
    const values = [...el.querySelectorAll('input,textarea')].map((field) => field.value);
    return { found: true, text: [el.innerText, ...values].join(' ').replace(/\s+/g, ' ').trim() };
}

/** Runs in the page: presses the panel's own close button. Says what happened */
async function closePanel(root) {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    const visible = () =>
        [...document.querySelectorAll(root)].find(
            (one) => one.checkVisibility() && one.getBoundingClientRect().width > 0
        );
    const el = visible();
    if (!el) return 'no panel';
    const box = el.closest('[data-toolasha-surface]') ?? el;
    const exit = [...box.querySelectorAll('button,[role="button"],[title],[aria-label]')].find((one) => {
        const label = one.getAttribute('aria-label') || one.title || '';
        const presses = one.matches('button,[role="button"]') || getComputedStyle(one).cursor === 'pointer';
        return presses && (/^(×|✕|✖|x|close)$/i.test(one.textContent.trim()) || /^close\b/i.test(label));
    });
    if (!exit) return 'no close button';
    exit.click();
    await sleep(500);
    // That very panel: the scene's selector may match others that stay open
    const stays = el.isConnected && el.checkVisibility() && el.getBoundingClientRect().width > 0;
    return stays ? 'the close button did not close it' : 'closed';
}

/** Runs in the page */
const measure = async (seeing) => (await import('/checks.js')).runChecks(document, seeing);

/** Why the panel does not count, by the scene's own marks and by the lab's floor */
async function refusal(handle, expect, helpers, own) {
    if (!expect?.root) return 'the scene states no panel (expect.root)';
    let text;
    if (own && helpers.readPanel && helpers.shortfall) {
        const seen = await handle.run(helpers.readPanel, expect.root, expect.read ?? null);
        const wrong = helpers.shortfall(seen, expect);
        if (wrong.length) return wrong.join('; ');
        text = seen.text;
    } else {
        const seen = await handle.run(readRoot, { root: expect.root, popup: Boolean(expect.popup) });
        if (!seen.found) return `no visible panel at ${expect.root}`;
        text = seen.text;
    }
    return text.length < MIN_LETTERS ? `the panel holds ${text.length} letters, ${MIN_LETTERS} asked` : null;
}

/**
 * Opens one scene, measures it, takes its steps, closes and reopens its panel.
 * @returns {Promise<Object>} `{phases: [{name, picture, rows}], failures: [{phase, reason}], notes, opened, times}`
 */
async function play({ browser, engine, view, scene, lab, gameData, helpers, sprite }) {
    const page = await browser.page(view);
    const result = { phases: [], failures: [], notes: [], opened: false, times: {} };
    const data = typeof scene.inputs !== 'function';
    let handle = null;
    let phase = 'open';
    let from = performance.now();
    const lap = (name) => {
        result.times[name] = (result.times[name] ?? 0) + performance.now() - from;
        from = performance.now();
    };
    const look = async (name) => {
        const seeing = { scene: scene.id, layer: 'L', engine, name: view.name, touch: view.touch };
        const rows = (await handle.run(measure, seeing)).filter((row) => !row.listed);
        result.phases.push({ name, picture: await handle.picture(), rows });
        lap('measure');
    };
    try {
        const given = data
            ? helpers.toLabScene(scene, gameData, { sprite })
            : { ...scene.inputs(gameData), id: scene.id };
        if (scene.asks) {
            // The script waits at its own question and never starts: that is the state to be seen
            const asked = await lab.openScene(page, given).catch((error) => error);
            if (asked?.kind !== 'question') throw asked instanceof Error ? asked : new Error('no question was asked');
            handle = { run: page.run, picture: page.picture };
        } else {
            handle = await lab.openScene(page, given);
        }
        lap('start');
        await handle.run(stillBackground);
        if (data && !scene.asks && !scene.unsettled) await handle.settle();
        lap('settle');
        if (data && !scene.standing && scene.expect?.root) {
            const early = await handle.run(readRoot, { root: scene.expect.root });
            if (early.found) throw new Error('the panel was there before open()');
        }
        for (const message of (data && scene.inputs.messages) || []) await handle.send(message);
        await scene.open(handle);
        lap('drive');
        const why = await refusal(handle, scene.expect, helpers, data);
        if (why) throw new Error(why);
        await look('open');
        result.opened = true;
        phase = 'reopen';
        // A panel that is there before open() has nothing that would bring it back, unless the scene says how
        const once = scene.asks || (scene.standing && !scene.reopen);
        if (scene.expect.popup) result.notes.push('a window of its own: not measured');
        else if (once) result.notes.push('not reopened: it shows by itself, or is a question');
        else {
            const closed = await handle.run(closePanel, scene.expect.root);
            if (closed !== 'closed') result.notes.push(`not reopened: ${closed}`);
            else {
                // The script is settled by now: its start checks, run again over an opened panel, find the page changed
                await (scene.reopen ?? scene.open)({ ...handle, settle: async () => {} });
                lap('drive');
                const again = await refusal(handle, scene.expect, helpers, data);
                if (again) throw new Error(again);
                await look('reopen');
            }
        }
        // After the reopening: a step may leave the panel on another tab, which it then opens on
        for (const step of scene.steps ?? []) {
            // Some steps are for one screen only
            if (step.view && step.view !== view.name) continue;
            phase = step.name;
            await step.run(handle);
            lap('drive');
            if (data && step.expect && helpers.readPanel && helpers.shortfall) {
                const seen = await handle.run(helpers.readPanel, step.expect.root, step.expect.read ?? null);
                const wrong = helpers.shortfall(seen, step.expect);
                if (wrong.length) throw new Error(wrong.join('; '));
            }
            await look(step.name);
        }
    } catch (error) {
        result.failures.push({ phase, reason: error.message });
        // What the screen showed when it failed
        if (handle && !result.phases.some((one) => one.name === phase)) {
            await handle.picture().then(
                (picture) => result.phases.push({ name: phase, picture, rows: [] }),
                () => {}
            );
        }
    } finally {
        await page.close();
        // Each scene's server holds a copy of the game data: left open, a full pass runs out of memory
        await lab.stop();
    }
    return result;
}

// ---- The run ----

const fileName = (text) => text.replace(/[^\w.-]+/g, '-');

/** The item sheet the cached client itself names, of the versions cached */
function spriteName(cacheDir) {
    const client = readFileSync(join(cacheDir, 'index.html'), 'utf8').match(/static\/js\/(main\.[^"]+\.js)/)?.[1];
    const used = client && existsSync(join(cacheDir, client)) ? readFileSync(join(cacheDir, client), 'utf8') : '';
    const media = join(cacheDir, 'static', 'media');
    const sheets = existsSync(media) ? readdirSync(media).filter((name) => name.startsWith('items_sprite.')) : [];
    return { client, sprite: sheets.find((name) => used.includes(name)) ?? sheets[0] };
}

function pruneRuns(folder) {
    const runs = readdirSync(folder)
        .filter((name) => /^run-\d{8}-\d{6}$/.test(name))
        .sort();
    for (const name of runs.slice(0, -KEPT_RUNS)) rmSync(join(folder, name), { recursive: true, force: true });
}

async function main() {
    // The builds and browsers started from here inherit it: a run of hours leaves the machine usable
    setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
    const { values: args } = parseArgs({
        options: {
            against: { type: 'string' },
            current: { type: 'string' },
            changed: { type: 'boolean', default: false },
            fresh: { type: 'boolean', default: false },
            scene: { type: 'string' },
            folder: { type: 'string' },
            browser: { type: 'string', default: 'chrome' },
            views: { type: 'string', default: 'desktop,phone' },
            scenes: { type: 'string', default: join(HERE, 'scenes') },
            help: { type: 'boolean', short: 'h', default: false },
        },
    });
    if (args.help) return console.log(HELP);
    const started = Date.now();
    const engines = args.browser === 'both' ? Object.keys(BROWSERS) : [args.browser];
    if (engines.some((name) => !BROWSERS[name])) throw new Error('replay lab: --browser is chrome, firefox or both');
    const views = args.views === 'all' ? Object.values(VIEWS) : args.views.split(',').map((name) => VIEWS[name]);
    if (views.some((view) => !view))
        throw new Error(`replay lab: --views takes all, or ${Object.keys(VIEWS).join(', ')}`);
    // Desktop first, then the touch screens together: Firefox is another browser for those
    views.sort((a, b) => Number(a.touch) - Number(b.touch));

    const known = JSON.parse(readFileSync(join(HERE, 'known-flags.json'), 'utf8'));
    const broken = knownProblems(known);
    if (broken.length) throw new Error(`replay lab: ${broken.join('\n')}`);

    const currentBuild = args.current ? whichBuild(args.current) : { label: 'this checkout' };
    // Where the branch left main, not main's tip: what others landed since is not this change's
    const against = whichBuild(args.against ?? git('merge-base', currentBuild.sha ?? 'HEAD', 'main'));

    const loaded = await loadScenes(resolve(args.scenes));
    let left = [];
    if (args.changed) {
        const withScenes = [...new Set(loaded.scenes.map((scene) => scene.folder))];
        const touched = foldersOf(changedFiles(against, currentBuild), withScenes, readSources(ROOT));
        left = touched.left;
        const asked = [...touched.folders, ...(args.folder?.split(',') ?? [])];
        console.log(`changed since ${against.label}: ${asked.join(', ') || 'no folder that has scenes'}`);
        for (const path of left) console.log(`CHANGED AND NOT LOOKED AT: ${path}`);
        if (!asked.length) {
            console.log('nothing was drawn: this says nothing about the change');
            return;
        }
        args.folder = asked.join(',');
    }
    const scenes = chooseScenes(loaded.scenes, args);
    if (!scenes.length && !loaded.problems.length) {
        throw new Error(`replay lab: no scene in ${args.scenes} matches`);
    }

    const mainCheckout = resolve(git('rev-parse', '--path-format=absolute', '--git-common-dir'), '..');
    const cacheDir = [ROOT, mainCheckout]
        .map((dir) => join(dir, '.cache', 'game-bundle'))
        .find((dir) => existsSync(join(dir, 'index.html')));
    const gameData = loadGameData(ROOT) ?? loadGameData(mainCheckout);
    if (!cacheDir || !gameData) throw new Error('replay lab: no cached game styles or no static game data');
    const { client, sprite } = spriteName(cacheDir);

    const store = join(ROOT, '.cache', 'replay-lab');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const run = join(store, `run-${stamp}`);
    mkdirSync(join(run, 'pics'), { recursive: true });

    const labs = { current: await serveScenes({ cacheDir, build: buildOf(currentBuild, run, 'current') }) };
    const key =
        against.sha && beforeKey({ ...against, scenes: resolve(args.scenes), cacheDir, gameData: gameData.path });
    const before = key ? openBefore(store, key) : null;
    const labOf = async (side) =>
        (labs[side] ??= await serveScenes({ cacheDir, build: buildOf(against, run, 'other') }));
    let kept = 0;

    /** `engine|view|scene|side` → what `play` gave */
    const seen = new Map();
    const warnings = [];
    const notes = [];
    const labBroke = [];
    const seconds = {};
    for (const engine of engines) {
        const from = Date.now();
        const trap = await openTrap();
        let browser = null;
        try {
            browser = await BROWSERS[engine]({ scratch: run, trapPort: trap.port });
            console.log(`${engine}: ${browser.engine}`);
            for (const view of views) {
                for (const scene of scenes) {
                    for (const side of ['other', 'current']) {
                        const name = `${browser.engine}|${view.name}|${scene.id}`;
                        const drawn = side === 'other' && !args.fresh ? before?.read(name) : null;
                        if (drawn) {
                            kept++;
                            seen.set(`${engine}|${view.name}|${scene.id}|other`, drawn);
                            continue;
                        }
                        const result = await play({
                            browser,
                            engine,
                            view,
                            scene,
                            lab: await labOf(side),
                            gameData: gameData.data,
                            helpers: loaded.helpers,
                            sprite,
                        });
                        seen.set(`${engine}|${view.name}|${scene.id}|${side}`, result);
                        if (side === 'other') before?.write(name, result);
                        if (side === 'current') {
                            const bad = result.failures.map((f) => `${f.phase}: ${f.reason}`).join('; ');
                            console.log(`${engine} ${view.name} ${scene.id}: ${bad || 'drawn'}`);
                        }
                    }
                }
            }
        } catch (error) {
            // A scene's own failures are caught in `play`: what comes here is the browser or the lab
            labBroke.push(`${engine}: ${error.message}`);
        } finally {
            const ports = [trap.port, ...labs.current.ports, ...(labs.other?.ports ?? [])];
            const out = await browser?.stop();
            await trap.stop();
            seconds[engine] = Math.round((Date.now() - from) / 1000);
            if (out) {
                const own = new Set(ports.map((port) => `127.0.0.1:${port}`));
                const beyond = out.reached?.filter((line) => line.includes(' ') && !own.has(line.split(' ').pop()));
                if (!beyond) warnings.push(`${engine}: its network log was not readable`);
                else if (beyond.length) labBroke.push(`${engine} connected beyond the lab: ${beyond.join(', ')}`);
                if (out.others) {
                    const { others, killed, left } = out;
                    console.log(
                        `${engine} stop: others ${JSON.stringify(others)}, killed ${JSON.stringify(killed)}, left ${JSON.stringify(left)}`
                    );
                    if (others.gone.length)
                        warnings.push(`a Firefox that ran before is gone: ${others.gone.join(', ')}`);
                    if (left.length) warnings.push(`${engine} processes left running: ${left.join(', ')}`);
                }
            }
            console.log(`${engine}: the trap turned ${trap.asked.length} requests away`);
            if (trap.asked.length)
                warnings.push(`${engine} asked outside 127.0.0.1 (stopped): ${[...new Set(trap.asked)].join(', ')}`);
        }
    }
    await labs.current.stop();
    await labs.other?.stop();

    // ---- What it all says ----
    const rows = { current: [], other: [] };
    const measured = new Set();
    const compared = new Set();
    const failures = loaded.problems.map((problem) => ({ ...problem, where: 'scene files' }));
    const shown = [];
    const covered = [];
    const times = {};
    const changed = [];
    for (const scene of scenes) {
        const cells = [];
        for (const engine of engines) {
            for (const view of views) {
                const of = (side) => seen.get(`${engine}|${view.name}|${scene.id}|${side}`);
                const [after, before] = [of('current'), of('other')];
                if (!after || !before) {
                    failures.push({ scene: scene.id, where: `${engine} ${view.name}`, reason: 'not run' });
                    continue;
                }
                for (const [name, ms] of Object.entries(after.times)) times[name] = (times[name] ?? 0) + ms;
                for (const [side, result] of [
                    ['current', after],
                    ['other', before],
                ]) {
                    for (const failure of result.failures) {
                        failures.push({
                            scene: scene.id,
                            where: `${engine} ${view.name}, ${side === 'current' ? 'after' : 'before'}, ${failure.phase}`,
                            reason: failure.reason,
                        });
                    }
                    for (const phase of result.phases) rows[side].push(...phase.rows);
                }
                notes.push(...after.notes.map((note) => `${scene.id} ${engine} ${view.name}: ${note}`));
                const place = `${scene.id}|${engine}/${view.name}`;
                if (after.opened) measured.add(place);
                if (after.opened && before.opened) compared.add(place);
                if (after.opened && !scene.expect?.popup) covered.push({ id: scene.id, panels: scene.panels });

                const save = (side, phase) => {
                    const file = `pics/${side}--${fileName(`${scene.id}--${engine}-${view.name}--${phase.name}`)}.png`;
                    writeFileSync(join(run, file), phase.picture);
                    return file;
                };
                const names = [...new Set([...after.phases, ...before.phases].map((phase) => phase.name))];
                const phases = names.map((name) => {
                    const a = after.phases.find((phase) => phase.name === name);
                    const b = before.phases.find((phase) => phase.name === name);
                    const diff = a && b ? pictureDiff(a.picture, b.picture) : { changed: false };
                    if (diff.changed) {
                        changed.push({
                            scene: scene.id,
                            place: `${engine}/${view.name}`,
                            phase: name,
                            pixels: diff.pixels,
                        });
                    }
                    return {
                        name,
                        before: b && save('before', b),
                        after: a && save('after', a),
                        changed: diff.changed,
                        rows: a?.rows ?? [],
                    };
                });
                cells.push({ engine, view, phases });
            }
        }
        shown.push({ id: scene.id, folder: scene.folder, cells });
    }
    const flags = sortFlags({ ...rows, measured, compared, known });
    // A red box goes on the pictures of a new flag only
    const fresh = new Set(flags.fresh.flatMap((flag) => flag.places.map((place) => `${flag.key}@${place}`)));
    for (const scene of shown) {
        for (const cell of scene.cells) {
            for (const phase of cell.phases) {
                phase.boxes = phase.rows.filter((row) => fresh.has(`${flagKey(row)}@${placeOf(row)}`));
            }
        }
    }
    const report = coverage({ sources: readSources(ROOT), scenes: covered, minLetters: MIN_LETTERS });

    const dated = gameData.data.versionTimestamp ?? 'undated';
    notes.unshift(`client ${client}, game data ${dated} (${basename(gameData.path)})`);
    const dataFile = [ROOT, mainCheckout].map((dir) => join(dir, gameData.path)).find(existsSync);
    const old = freshness(cacheDir, {
        name: basename(gameData.path),
        date: statSync(dataFile).mtime,
        version: gameData.data.versionTimestamp,
    });
    for (const line of old) console.log(line);
    warnings.push(...old, ...labs.current.build.notes, ...left.map((path) => `changed and not looked at: ${path}`));
    if (kept)
        notes.unshift(
            `before: ${kept} of ${scenes.length * views.length * engines.length} looks kept from an earlier run`
        );
    const head = git('rev-parse', '--short=9', 'HEAD');
    const dirty = git('status', '--porcelain', '--untracked-files=no') ? ' with uncommitted changes' : '';
    const label = args.current ? currentBuild.label : `${head}${dirty}`;
    writeFileSync(
        join(run, 'results.json'),
        JSON.stringify(
            {
                current: label,
                other: against.label,
                flags,
                failures,
                changed,
                compared: [...compared],
                labBroke,
                warnings,
            },
            null,
            1
        )
    );
    const sheet = join(run, 'index.html');
    writeFileSync(
        sheet,
        renderSheet({
            current: label,
            other: against.label,
            flags,
            scenes: shown,
            failures,
            coverage: report,
            warnings: [...labBroke.map((line) => `THE LAB BROKE: ${line}`), ...warnings],
            notes,
        })
    );
    rmSync(join(run, 'build'), { recursive: true, force: true });
    pruneRuns(store);
    pruneBefore(store, key);

    const sceneViews = scenes.length * views.length * engines.length;
    const each = (name) => `${name} ${((times[name] ?? 0) / Math.max(1, sceneViews) / 1000).toFixed(1)}`;
    console.log(
        `\n${report.summary}; ${scenes.length} scenes, ${sceneViews * 2 - kept} page views in ${Math.round((Date.now() - started) / 1000)} s ` +
            `(${Object.entries(seconds)
                .map(([name, s]) => `${name} ${s} s`)
                .join(', ')}); ` +
            `seconds a view: ${['start', 'settle', 'drive', 'measure'].map(each).join(', ')}`
    );
    console.log(
        `worth a look: ${flags.fresh.length} new, ${flags.gone.length} gone, ${flags.same.length} as before, ` +
            `${flags.known.length} known; scenes not looked at in full: ${new Set(failures.map((f) => f.scene)).size}`
    );
    console.log(PROOF.join('\n'));
    console.log(`sheet: ${sheet}`);
    if (labBroke.length) throw new Error(`replay lab broke: ${labBroke.join('; ')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    if (process.argv[2] === '--build') await buildInto(process.argv[3], process.argv[4]);
    else await main();
}
