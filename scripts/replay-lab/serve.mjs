/**
 * The live page: the whole built script on a stand-in game page, from 127.0.0.1, in any browser the lab drives.
 *
 *     const lab = await serveScenes({ cacheDir, build });
 *     const open = await lab.openScene(await chrome.page(VIEWS.phone), scene);
 *
 * `openScene` resolves once the script has reached `startup:complete` with what the scene gave it, and throws a
 * `SceneError` with the reason in every other case. Every scene has a port to itself, so its storage is its own.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSP, gameStyles, pageHtml } from './browser-common.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const TYPES = {
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.json': 'application/json',
};

/** Longer than a start takes on a machine other work has filled */
const START_LIMIT = 90_000;

/** Why a scene is not a started script. `kind`: `script` (it failed), `question` (it waits for an answer), `late` */
export class SceneError extends Error {
    constructor(scene, kind, reason, status) {
        const { marks = [], errors = [], game } = status ?? {};
        const last = marks.at(-1)?.name ?? 'nothing';
        const login = game?.heard.includes('init_character_data') ? 'read' : 'not read';
        const said = errors.length ? `; first error: ${errors[0]}` : '';
        super(`replay lab: scene ${scene.id} did not start: ${reason} (last mark: ${last}; login ${login}${said})`);
        Object.assign(this, { name: 'SceneError', kind, reason, status });
    }
}

/**
 * The files a build asks the userscript manager for, in its own order, and itself last.
 * @param {string} build - A folder with `Toolasha.user.js` and `libraries/`, or one `.user.js` file
 * @returns {{version: string, hash: string, files: Map<string, string>, notes: string[]}} `files`: address → path
 */
export function readBuild(build) {
    const main = build.endsWith('.js') ? build : join(build, 'Toolasha.user.js');
    const header = readFileSync(main, 'utf8').split('// ==/UserScript==')[0];
    const files = new Map();
    const notes = [];
    for (const [, address] of header.matchAll(/^\/\/ @require\s+(\S+)/gm)) {
        const name = basename(address);
        const [, module, asked] = address.match(/\/npm\/([^@/]+)@([\d.]+)\//) ?? [];
        let path = join(dirname(main), 'libraries', name);
        if (module) {
            const dist = dirname(require.resolve(module));
            path = join(dist, name);
            const { version } = JSON.parse(readFileSync(join(dist, '..', 'package.json'), 'utf8'));
            if (version !== asked) notes.push(`${module} is ${version} here, the script asks for ${asked}`);
        }
        if (!existsSync(path)) throw new Error(`replay lab: the build asks for ${address}, which is not at ${path}`);
        files.set(`/script/${name}`, path);
    }
    files.set(`/script/${basename(main)}`, main);
    const sum = createHash('sha1');
    for (const path of files.values()) sum.update(readFileSync(path));
    const version = header.match(/@version\s+(\S+)/)?.[1];
    return { version, hash: sum.digest('hex').slice(0, 12), files, notes };
}

/** `@Header_totalLevel` → the class of that name in the game's stylesheets, hash included */
export function gameClasses(html, css) {
    return html.replace(/@([A-Z]\w+_[a-zA-Z]+)\b/g, (_, name) => {
        const found = css.match(new RegExp(`\\.(${name}__[\\w-]+)`));
        if (!found) throw new Error(`replay lab: the cached stylesheet has no class ${name}`);
        return found[1];
    });
}

/** The game's asset-manifest.json for the cached pictures: of two versions of one, the client's own */
function pictureList(cacheDir) {
    const media = join(cacheDir, 'static', 'media');
    const names = existsSync(media) ? readdirSync(media) : [];
    const [, client] = readFileSync(join(cacheDir, 'index.html'), 'utf8').match(/static\/js\/(main\.[^"]+\.js)/) ?? [];
    const used = client && existsSync(join(cacheDir, client)) ? readFileSync(join(cacheDir, client), 'utf8') : '';
    const files = {};
    for (const name of names.sort((a, b) => used.includes(a) - used.includes(b))) {
        files[`static/media/${name.replace(/\.[0-9a-f]+\./, '.')}`] = `/static/media/${name}`;
    }
    return { files };
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** Ports this process has served a scene from, whichever lab: the browser's profile still holds what each one stored */
const usedPorts = new Set();

/**
 * A server on a port no scene has had. The system hands a closed port out again, and a port is an origin, so the second
 * scene on it would find the first one's database (`storage is not empty`).
 * @param {() => import('node:http').Server} make - A new server, not yet listening
 * @param {Set<number>} [used]
 */
export async function listenOnUnused(make, used = usedPorts) {
    // Kept open until a new port comes, so the system cannot hand the same one out again
    const held = [];
    try {
        for (;;) {
            const server = make();
            await new Promise((done) => server.listen(0, '127.0.0.1', done));
            const { port } = server.address();
            if (!used.has(port)) {
                used.add(port);
                return { server, port };
            }
            held.push(server);
        }
    } finally {
        for (const server of held) server.close();
    }
}

/**
 * @param {Object} options
 * @param {string} options.cacheDir - The ignored `.cache/game-bundle`: styles, fonts and pictures
 * @param {string} options.build - See `readBuild`
 * @returns {Promise<Object>} `{openScene(page, scene, {limit?}), build, ports, missing, stop()}`; `ports` are the
 *   addresses the browser may have connected to, `missing` what a page asked this server for and it has not
 */
export async function serveScenes({ cacheDir, build }) {
    const script = readBuild(build);
    const sheets = gameStyles(cacheDir);
    const css = sheets.map((name) => readFileSync(join(cacheDir, name), 'utf8')).join('\n');
    const roots = { css: cacheDir, static: join(cacheDir, 'static'), fonts: join(cacheDir, 'fonts') };
    const pictures = JSON.stringify(pictureList(cacheDir));
    const shell = readFileSync(join(HERE, 'page.html'), 'utf8');
    const servers = new Set();
    const ports = new Set();
    const missing = new Set();

    /** One server per scene: a port is an origin, and an origin has its own database, storage and locks */
    const serve = async (scene) => {
        const html = pageHtml(
            {
                styles: '<link rel="icon" href="data:,">\n<script src="/scene.js"></script><script src="/stand-in.js"></script>',
                body: gameClasses(
                    shell.replace('<!-- scene -->', () => scene.body ?? ''),
                    css
                ),
            },
            sheets
        );
        const given = JSON.stringify({ scene, scripts: [...script.files.keys()], version: script.version });
        const made = {
            '/': ['text/html; charset=utf-8', html],
            '/scene.js': [TYPES['.js'], `window.replayLabScene = ${given};`],
            '/asset-manifest.json': [TYPES['.json'], pictures],
        };
        const answer = (request, response) => {
            const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
            const send = (type, body) => {
                response.writeHead(200, { 'content-type': type, 'content-security-policy': CSP });
                response.end(body);
            };
            if (made[pathname]) return send(...made[pathname]);
            const [, top, ...rest] = pathname.split('/');
            let path = script.files.get(pathname);
            if (pathname === '/stand-in.js' || pathname === '/checks.js') path = join(HERE, pathname);
            if (!path && roots[top]) {
                const inside = resolve(roots[top], ...rest);
                if (inside.startsWith(resolve(roots[top]) + sep)) path = inside;
            }
            if (path && existsSync(path) && extname(path)) {
                return send(TYPES[extname(path)] ?? 'application/octet-stream', readFileSync(path));
            }
            missing.add(pathname);
            response.writeHead(404).end();
        };
        const { server, port } = await listenOnUnused(() => createServer(answer));
        servers.add(server);
        ports.add(port);
        const close = async () => {
            if (!servers.delete(server)) return;
            await new Promise((done) => (server.closeAllConnections(), server.close(done)));
        };
        return { url: `http://127.0.0.1:${port}/`, close };
    };

    /**
     * @param {Object} page - From a browser driver: `{open, run, picture}`
     * @param {Object} scene - `{id, now, gameData, login, settings?, prices?, marketValues?, records?, gm?, body?,
     *   undrawn?, seed?, firstRun?}`. `now`: the moment the page shows. `gameData`, `login`, `prices`: the game's own shapes.
     *   `settings`: `{id: value}` over the defaults. `records`: `{store: {key: value}}` as stored. `gm`: the userscript
     *   manager's values. `body`: stand-ins inside the main panel. `undrawn`: keys of features and anchors known to be
     *   missing on it, which `settle()` then lets pass. `firstRun`: nothing stored, so a question is asked
     * @param {{limit?: number}} [options] - Milliseconds the start may take
     * @returns {Promise<Object>} `{url, startMs, marks, run, picture, status(), send(message), setClock(ms), settle(),
     *   close()}`
     */
    const openScene = async (page, scene, { limit = START_LIMIT } = {}) => {
        const from = performance.now();
        const { url, close } = await serve(scene);
        const status = () => page.run(() => window.replayLab.status());
        const late = Symbol('late');
        const inTime = (work) => {
            const left = Math.max(0, limit - (performance.now() - from));
            let timer;
            const end = new Promise((done) => (timer = setTimeout(done, left, late)));
            return Promise.race([work, end]).finally(() => clearTimeout(timer));
        };
        let seen = null;
        const opening = page.open(url, { sheets: sheets.length + 1 });
        opening.catch(() => {});
        if ((await inTime(opening)) !== late) {
            for (;;) {
                const next = await inTime(status()).catch((error) => error);
                if (next === late || /no answer in/.test(next.message)) break;
                if (next instanceof Error) throw new SceneError(scene, 'script', next.message, seen);
                seen = next;
                if (seen.failure) throw new SceneError(scene, seen.failure.kind, seen.failure.reason, seen);
                if (seen.done) break;
                if ((await inTime(pause(50))) === late) break;
            }
        }
        if (!seen?.done) {
            const what = seen?.waitingForPrices ? 'never took in its prices' : 'never reached startup:complete';
            throw new SceneError(scene, 'late', `${what} in ${limit / 1000} s`, seen);
        }
        return {
            url,
            startMs: Math.round(performance.now() - from),
            marks: seen.marks,
            run: page.run,
            picture: page.picture,
            status,
            /** A game message, heard by the script the way the client hears it */
            send: (message) => page.run((given) => window.replayLab.send(given), message),
            setClock: (time) => page.run((given) => window.replayLab.setClock(given), time),
            /** Waits out the checks that run after the start. Throws when a question or an undrawn feature is left. */
            settle: async () => {
                const undrawn = await page.run(() => window.replayLab.settle());
                const after = await status();
                if (undrawn.length) throw new SceneError(scene, 'script', undrawn.join('; '), after);
                if (after.question) throw new SceneError(scene, 'question', `asked "${after.question}"`, after);
                return after;
            },
            close,
        };
    };

    const stop = async () => {
        for (const server of [...servers]) {
            servers.delete(server);
            await new Promise((done) => (server.closeAllConnections(), server.close(done)));
        }
    };
    return { openScene, build: script, ports, missing, stop };
}
