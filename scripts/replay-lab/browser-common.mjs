/**
 * What every browser driver of the replay lab shares: the screens, the local page server, the wire to the browser and
 * the closed door to the network.
 *
 * Nothing here may reach the internet. Pages come from 127.0.0.1 only; their Content-Security-Policy refuses any other
 * address, and the browser is given `trap` as its proxy, so what the browser itself asks for ends there and is listed.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import '../yield-to-game.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const VIEWS = {
    desktop: { name: 'desktop', width: 1280, height: 800, touch: false },
    phone: { name: 'phone', width: 412, height: 780, touch: true },
    narrow: { name: 'narrow', width: 360, height: 640, touch: true },
    landscape: { name: 'landscape', width: 800, height: 360, touch: true },
};

export const CSP =
    "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'; worker-src blob:; frame-src 'none'; object-src 'none'";

/** A call the browser has not answered by then never will be */
const WIRE_WAIT = 30_000;

const TYPES = {
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.html': 'text/html',
};

/** The newest cached client's stylesheets, as its own index.html names them */
export function gameStyles(cacheDir) {
    const html = readFileSync(join(cacheDir, 'index.html'), 'utf8');
    const names = [...html.matchAll(/href="\/static\/css\/([^"]+\.css)"/g)].map((match) => match[1]);
    if (!names.length) throw new Error('replay lab: the cached index.html names no stylesheet');
    for (const name of names) readFileSync(join(cacheDir, name));
    return names;
}

const escapeAttribute = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

/** A harvested page as a whole document, on the game's styles and fonts and with nothing moving */
export function pageHtml({ styles = '', body = '', attributes = {} }, sheets) {
    const links = ['/fonts/fonts.css', ...sheets.map((name) => `/css/${name}`)];
    const own = Object.entries(attributes).map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
${links.map((href) => `<link rel="stylesheet" href="${href}">`).join('\n')}
<style>*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}</style>
${styles}</head><body${own.join('')}>${body}</body></html>`;
}

/**
 * @param {string} cacheDir - The ignored `.cache/game-bundle`
 * @returns {Promise<Object>} `{url, sheets, setPage(id, html, headers?), missing, stop()}`
 */
export async function servePages(cacheDir) {
    const pages = new Map();
    const missing = new Set();
    const sheets = gameStyles(cacheDir);
    const roots = { css: cacheDir, static: join(cacheDir, 'static'), fonts: join(cacheDir, 'fonts') };
    const server = createServer((request, response) => {
        const { pathname } = new URL(request.url, 'http://127.0.0.1');
        const [, top, ...rest] = decodeURIComponent(pathname).split('/');
        const send = (type, body, csp = CSP) => {
            response.writeHead(200, { 'content-type': type, ...(csp ? { 'content-security-policy': csp } : {}) });
            response.end(body);
        };
        try {
            if (top === 'page' && pages.has(rest[0])) {
                const { html, open } = pages.get(rest[0]);
                return send('text/html; charset=utf-8', html, open ? '' : CSP);
            }
            if (top === 'checks.js') return send(TYPES['.js'], readFileSync(join(HERE, 'checks.js')));
            const file = resolve(roots[top] ?? '', ...rest);
            if (roots[top] && file.startsWith(resolve(roots[top]) + sep)) {
                return send(TYPES[extname(file)] ?? 'application/octet-stream', readFileSync(file));
            }
        } catch {
            // Not cached: answered as missing below
        }
        missing.add(pathname);
        response.writeHead(404).end();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        sheets,
        missing,
        /** `open` leaves the page's own policy out, for the test that the browser's door is shut as well */
        setPage: (id, html, { open = false } = {}) => pages.set(id, { html, open }),
        stop: () => new Promise((done) => (server.closeAllConnections(), server.close(done))),
    };
}

/** A proxy that lets nothing through and lists who asked: `{port, asked, stop()}` */
export async function openTrap() {
    const asked = [];
    const server = createServer((request, response) => {
        asked.push(request.url);
        // Hung up on, not answered: a refusal would still look like a reply to a page that asks blindly
        response.destroy();
    });
    server.on('connect', (request, socket) => {
        asked.push(`CONNECT ${request.url}`);
        socket.on('error', () => {});
        socket.destroy();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const stop = () => new Promise((done) => (server.closeAllConnections(), server.close(done)));
    return { port: server.address().port, asked, stop };
}

/**
 * JSON messages over a WebSocket, as both Chrome's debugging port and WebDriver BiDi speak them.
 * @param {string} address
 * @returns {Promise<Object>} `{send(method, params, extra?), on(method, handler), close()}`
 */
export async function connect(address) {
    const socket = new WebSocket(address);
    await new Promise((done, fail) => {
        socket.onopen = done;
        socket.onerror = () => fail(new Error(`replay lab: no answer at ${address}`));
    });
    let last = 0;
    const waiting = new Map();
    const handlers = [];
    socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        const call = waiting.get(message.id);
        if (call) {
            waiting.delete(message.id);
            // Chrome puts the text in `error.message`; BiDi puts a code in `error` and the text in `message`
            const failed = message.error?.message ?? message.message ?? message.error;
            if (message.error) call.fail(new Error(`${call.method}: ${failed}`));
            else call.done(message.result);
        } else {
            for (const [method, handler] of handlers) if (method === message.method) handler(message);
        }
    };
    socket.onclose = () => {
        for (const { fail, method } of waiting.values()) fail(new Error(`${method}: the browser went away`));
        waiting.clear();
    };
    return {
        send: (method, params = {}, extra = {}) =>
            new Promise((done, fail) => {
                const id = ++last;
                const late = setTimeout(() => {
                    waiting.delete(id);
                    fail(new Error(`${method}: no answer in ${WIRE_WAIT / 1000} s`));
                }, WIRE_WAIT);
                const settle = (then) => (value) => (clearTimeout(late), then(value));
                waiting.set(id, { done: settle(done), fail: settle(fail), method });
                socket.send(JSON.stringify({ id, method, params, ...extra }));
            }),
        on: (method, handler) => handlers.push([method, handler]),
        close: () => socket.close(),
    };
}

/** Start a browser, with `env` added to this process's own. The process returned is the only one the lab ever stops. */
export function startProcess(exe, args, env = {}) {
    const child = spawn(exe, args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } });
    child.exited = new Promise((done) => child.once('exit', done));
    child.failed = new Promise((_, fail) => child.once('error', fail));
    child.failed.catch(() => {});
    return child;
}

/** Wait for the process we started to end, and end it (that one, by its id) when it does not */
export async function stopProcess(child, ms = 5000) {
    const late = new Promise((done) => setTimeout(done, ms, 'late').unref());
    if ((await Promise.race([child.exited, late])) === 'late') {
        child.kill();
        await child.exited;
    }
}

/** Runs in the page: what screen it believes it is on */
export const readView = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
    touch: matchMedia('(pointer: coarse)').matches,
    fonts: document.fonts.check('14px Roboto') && document.fonts.size > 0,
    sheets: [...document.styleSheets].filter((sheet) => sheet.href && sheet.cssRules.length > 0).length,
});

/** A page on the wrong screen proves nothing, so it ends the run instead of passing */
export function assertView(actual, view, sheets) {
    const wrong = ['width', 'height', 'touch'].filter((key) => actual[key] !== view[key]);
    if (!actual.fonts) wrong.push('fonts');
    if (actual.sheets < sheets) wrong.push('sheets');
    if (wrong.length) {
        const [is, asked] = [JSON.stringify(actual), JSON.stringify(view)];
        throw new Error(`replay lab: not the asked screen (${wrong.join(', ')}): page says ${is}, asked for ${asked}`);
    }
}
