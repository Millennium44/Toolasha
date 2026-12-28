/**
 * Package R0's stop test: do the checks, on harvested pages in Chrome, catch 4 of 5 known past faults?
 *
 *   node scripts/replay-lab/stop-test.mjs                   the whole test: build, fixtures, precondition, bugs, main
 *   ... --browser firefox                                  the same in Firefox; Chrome when not said
 *   node scripts/replay-lab/stop-test.mjs fixtures          each check on its bad and near-miss pages, and the network door
 *   node scripts/replay-lab/stop-test.mjs panels <n>/<of>   flags on other panels' pages, unmodified main (tuning, holdout)
 *                                                           `saved` after it draws the pages of the last run again
 *   node scripts/replay-lab/stop-test.mjs build            the five bugs' pages, with the fix taken out and with it
 *   node scripts/replay-lab/stop-test.mjs precondition     is each fault there to be seen? (before any check is run)
 *   node scripts/replay-lab/stop-test.mjs bugs             the 4-of-5 test on those pages
 *   node scripts/replay-lab/stop-test.mjs main             flags on those panels' pages as main has them
 *   node scripts/replay-lab/stop-test.mjs picture <pages folder> <view> <text of the page's name>
 *
 * Pages, trees and pictures go to the ignored `.cache/replay-lab`.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChrome } from './browser-chrome.mjs';
import { assertView, CSP, openTrap, pageHtml, readView, servePages, VIEWS } from './browser-common.mjs';
import { openFirefox } from './browser-firefox.mjs';
import { FIXTURES } from './checks-fixtures.mjs';
import { samePlace } from './checks.js';
import { harvest } from './harvest.config.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const LAB = join(ROOT, '.cache', 'replay-lab');
/** `main` as it was when the test was run: the pages are built from this commit, whatever is checked out */
const MAIN = '9b1cfad7d';
/** The panels of the five bugs. Their pages are never used for tuning. */
const HELD_BACK = /networth-history-chart|enhancement-ui|sim-editor|alchemy-best-items|skilling-optimizer/;

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });

/** The game's cached styles and fonts: this checkout's, or the main checkout's when this is an agent's worktree */
function gameCache() {
    const main = resolve(git('rev-parse', '--path-format=absolute', '--git-common-dir').trim(), '..');
    const found = [ROOT, main]
        .map((dir) => join(dir, '.cache', 'game-bundle'))
        .find((dir) => existsSync(join(dir, 'fonts')));
    if (!found) throw new Error('replay lab: no cached game styles and fonts (.cache/game-bundle)');
    return found;
}

/** A plain copy of a commit under the ignored folder: tests run there, so no tracked file is ever changed */
function tree(commit) {
    const dir = join(LAB, 'trees', commit);
    if (!existsSync(join(dir, 'vitest.config.js'))) {
        mkdirSync(dir, { recursive: true });
        const tar = execFileSync('git', ['archive', '--format=tar', commit], { cwd: ROOT, maxBuffer: 1 << 30 });
        execFileSync('tar', ['-xf', '-'], { cwd: dir, input: tar, maxBuffer: 1 << 30 });
    }
    return dir;
}

const hash = (text) => createHash('sha1').update(text).digest('hex').slice(0, 12);

/** The browser, its trap and the page server, together: `draw(page, view)` puts a page up and runs the checks on it */
async function openLab() {
    mkdirSync(LAB, { recursive: true });
    const server = await servePages(gameCache());
    const trap = await openTrap();
    const browser = await openBrowser({ scratch: LAB, trapPort: trap.port });
    let open = null;
    const asked = new Set();
    const closeTab = async () => {
        if (!open) return;
        for (const url of open.tab.asked) asked.add(url);
        await open.tab.close();
        open = null;
    };
    const put = async (saved, view) => {
        // One page at a time: this machine is shared with the game and other test runs
        if (open?.view !== view.name) {
            await closeTab();
            open = { view: view.name, tab: await browser.page(view) };
        }
        const { tab } = open;
        const id = hash(saved.scene + view.name);
        server.setPage(id, pageHtml(saved, server.sheets));
        await tab.open(`${server.url}/page/${id}`, { sheets: server.sheets.length + 1 });
        await tab.run(async () => (await import('/checks.js')).settlePanels(document));
        return tab;
    };
    const draw = async (saved, view, layer = 'H') => {
        const tab = await put(saved, view);
        const seen = { scene: saved.scene, layer, engine: browser.engine, name: view.name, touch: view.touch };
        const result = await tab.run(async (view) => {
            const { measureContent, runChecks } = await import('/checks.js');
            return { rows: runChecks(document, view), ...measureContent(document) };
        }, seen);
        return { ...result, tab };
    };
    const stop = async () => {
        await closeTab().catch(() => {});
        const { reached, others, killed, left } = await browser.stop();
        await trap.stop();
        await server.stop();
        const outside = [...asked].filter((url) => !/^(http:\/\/127\.0\.0\.1:|about:|data:|blob:)/.test(url));
        const own = new RegExp(`127\\.0\\.0\\.1:(${new URL(server.url).port}|${trap.port})$`);
        const beyond = reached?.filter((address) => !own.test(address)) ?? null;
        const missing = [...server.missing];
        return { trapped: [...new Set(trap.asked)], outside, reached, beyond, missing, others, killed, left };
    };
    return { browser, server, trap, put, draw, closeTab, stop };
}

/** Each page once: tests leave many identical ones, and an empty one is not a page */
function distinct(pages) {
    const known = new Set();
    return pages.filter((page) => {
        const key = hash(page.styles + page.body);
        if (page.letters === 0 || known.has(key)) return false;
        return known.add(key);
    });
}

const argv = process.argv.slice(2);
const named = argv.indexOf('--browser');
const ENGINE = named < 0 ? 'chrome' : argv.splice(named, 2)[1];
/** The browser driver every step draws with */
const openBrowser = { chrome: openChrome, firefox: openFirefox }[ENGINE];
if (!openBrowser) throw new Error(`no browser ${ENGINE}: chrome or firefox`);

const show = (row) =>
    `${row.check} ${row.view} ${row.side ?? ''} by ${row.by}  ${row.path}\n      "${row.text}"` +
    `${row.what && row.what !== row.path ? `\n      in it: ${row.what}` : ''}${row.other ? `\n      with: ${row.other}` : ''}` +
    `${row.left ? `\n      left: ${row.left}` : ''}${row.cut ? `\n      cut: ${row.cut}` : ''}`;

const doorLine = ({ trapped, outside, reached, beyond, others, killed, left }) =>
    (others
        ? `processes: others ${JSON.stringify(others)}; killed ${JSON.stringify(killed)}; left ${JSON.stringify(left)}\n`
        : '') +
    `network: pages asked for ${outside.length} outside addresses; the trap stopped ${trapped.length} ` +
    `(${trapped.slice(0, 6).join(', ')}); ${ENGINE}'s own log: ` +
    (reached
        ? `connected to ${reached.length} addresses, ${beyond.length} beyond ours ${beyond.join(', ')}`
        : 'NOT READABLE');

/** The door: a page that tries to leave, with its own policy and without */
async function proveDoor(lab) {
    const canary = createServer((request, response) => response.end('reached'));
    let hits = 0;
    canary.on('connection', () => hits++);
    await new Promise((done) => canary.listen(0, '127.0.0.2', done));
    const { port } = canary.address();
    // The canary must be there to be missed
    const direct = await fetch(`http://127.0.0.2:${port}/`).then((reply) => reply.text());
    const before = hits;
    const targets = [
        `http://127.0.0.2:${port}/`,
        'http://192.0.2.1/',
        'https://example.com/',
        'https://api-test.milkywayidle.com/',
    ];
    const tab = await lab.browser.page(VIEWS.desktop);
    const results = {};
    for (const open of [false, true]) {
        const id = `door-${open}`;
        lab.server.setPage(id, '<!doctype html><title>door</title>', { open });
        await tab.open(`${lab.server.url}/page/${id}`);
        results[open ? 'no policy' : 'policy'] = await tab.run(async (urls) => {
            const refused = new Set();
            document.addEventListener('securitypolicyviolation', (event) => refused.add(event.blockedURI));
            const tries = urls.flatMap((url) => [
                fetch(url, { mode: 'no-cors' }).then(
                    () => `fetch reached ${url}`,
                    () => null
                ),
                new Promise((done) => {
                    const img = new Image();
                    img.onload = () => done(`image reached ${url}`);
                    img.onerror = () => done(null);
                    img.src = url;
                }),
                new Promise((done) => {
                    try {
                        const socket = new WebSocket(url.replace('http', 'ws'));
                        socket.onopen = () => done(`socket reached ${url}`);
                        socket.onerror = () => done(null);
                    } catch {
                        done(null);
                    }
                }),
            ]);
            const got = await Promise.all(tries);
            return { tried: got.length, reached: got.filter(Boolean), refusedByPolicy: refused.size };
        }, targets);
    }
    await tab.close();
    await new Promise((done) => (canary.closeAllConnections(), canary.close(done)));
    return { direct, canaryHits: hits - before, results };
}

async function fixtures(lab) {
    let wrong = 0;
    for (const { check, bad, near, view, html } of FIXTURES) {
        const { rows } = await lab.draw({ scene: `${check} ${bad ?? near}`, body: html }, VIEWS[view]);
        const hits = rows.filter((row) => row.check === check);
        const ok = bad ? hits.length > 0 : hits.length === 0;
        if (!ok) wrong++;
        console.log(
            `${ok ? 'ok   ' : 'WRONG'} ${check} ${bad ? 'bad: ' : 'near:'} ${bad ?? near}${ok ? '' : `\n${hits.map(show).join('\n')}`}`
        );
        const others = rows.filter((row) => row.check !== check && !row.listed);
        if (near && others.length) console.log(`        also: ${others.map(show).join('\n        ')}`);
    }
    // A page on the wrong screen must end the run
    await lab.closeTab();
    const mouse = await lab.browser.page({ ...VIEWS.phone, touch: false });
    lab.server.setPage('mouse', pageHtml({ body: 'x' }, lab.server.sheets));
    await mouse.open(`${lab.server.url}/page/mouse`);
    let refused = false;
    try {
        assertView(await mouse.run(readView), VIEWS.phone, lab.server.sheets.length + 1);
    } catch (error) {
        refused = /touch/.test(error.message);
    }
    if (!refused) wrong++;
    console.log(`${refused ? 'ok   ' : 'WRONG'} a mouse page is refused as a phone`);
    await mouse.close();
    const door = await proveDoor(lab);
    const left = await lab.stop();
    const doorShut = door.direct === 'reached' && door.canaryHits === 0 && left.beyond?.length === 0;
    const reached = Object.values(door.results).flatMap((result) => result.reached);
    if (!doorShut || reached.length) wrong++;
    console.log(`door ${doorShut && !reached.length ? 'shut' : 'OPEN'}: ${JSON.stringify(door)}`);
    console.log(doorLine(left));
    console.log(`policy: ${CSP}`);
    console.log(wrong ? `${wrong} WRONG` : `all ${FIXTURES.length} fixtures right`);
    if (wrong) process.exitCode = 1;
}

/** Panel files as panel-command-coverage.test.js finds them, by the plainest of its shapes, with a test of their name */
function panelTests(dir) {
    const shape =
        /createPanel\(|makeResizable\b|makeDraggable\b|registerFloatingPanel\b|attachMinimize\b|Z_FLOATING_PANEL\b|restoreGeometry\b|Z_MODAL\b|position:\s*fixed/;
    return readdirSync(join(dir, 'src', 'features'), { recursive: true })
        .map((name) => `src/features/${name.replaceAll('\\', '/')}`)
        .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js') && !HELD_BACK.test(name))
        .filter(
            (name) =>
                existsSync(join(dir, name.replace(/\.js$/, '.test.js'))) &&
                shape.test(readFileSync(join(dir, name), 'utf8'))
        )
        .map((name) => name.replace(/\.js$/, '.test.js'))
        .sort();
}

const readPages = (out) =>
    readdirSync(out)
        .sort()
        .flatMap((name) => JSON.parse(readFileSync(join(out, name), 'utf8')));

async function panels(lab, part, saved) {
    const [n, of] = part.split('/').map(Number);
    const dir = tree(MAIN);
    const files = panelTests(dir).filter((_, i) => i % of === n - 1);
    for (const view of [VIEWS.phone, VIEWS.desktop]) {
        const out = join(LAB, 'pages', `panels-${n}-${of}-${view.name}`);
        const { pages, summary } = saved
            ? { pages: readPages(out), summary: 'saved pages' }
            : await harvest(files, { view, out, root: dir });
        const each = distinct(pages);
        const flags = [];
        const start = Date.now();
        let thin = 0;
        for (const page of each) {
            const { rows, letters } = await lab.draw(page, view);
            if (letters < 20) thin++;
            flags.push(...rows.filter((row) => !row.listed));
        }
        const seconds = ((Date.now() - start) / 1000).toFixed(1);
        const kinds = new Map();
        for (const row of flags) {
            const key = `${row.scene.split(' :: ')[0]} ${row.check} ${row.path}`;
            if (!kinds.has(key)) kinds.set(key, []);
            kinds.get(key).push(row);
        }
        writeFileSync(join(out, '..', `panels-${n}-${of}-${view.name}.rows.json`), JSON.stringify(flags, null, 1));
        console.log(`\n== ${view.name}: ${files.length} test files (${summary})`);
        console.log(
            `${pages.length} pages, ${each.length} distinct, ${thin} thin; ${flags.length} flags, ${kinds.size} places; ${seconds} s`
        );
        let file = '';
        for (const [key, same] of kinds) {
            const [name] = key.split(' ');
            if (name !== file) console.log(`\n${(file = name)}`);
            const { check, side = '', by, items, path, text, scene } = same[0];
            console.log(
                `  [${same.length}] ${check} ${side} ${by} x${items}  ${path}  "${text.slice(0, 30)}"  <${scene.split(' :: ')[1].slice(0, 90)}>`
            );
        }
    }
    console.log(doorLine(await lab.stop()));
}

/**
 * The five faults, fixed in the plan before any run. Each is built twice from the test file its fix changed: `main` with
 * only the fix's own lines put back (before) and `main` as it is (after).
 * - `fault` is the one-off measurement of that bug, in px. It must show the fault on the before page, or the page is too
 *   thin and the bug is swapped for a reserve. It is not a check and no check is judged by it.
 * - `touched` are the elements the fix changed: a flag anywhere else is no catch. `inside` ones count with all they hold.
 */
const BUGS = [
    {
        commit: 'a97795671',
        what: 'net worth chart figures',
        source: 'src/features/networth/networth-history-chart.js',
        view: 'phone',
        fault: () => {
            const row = document.querySelector('#mwi-nw-chart-stats');
            return row && row.scrollWidth - row.clientWidth;
        },
        touched: () => {
            const row = document.querySelector('#mwi-nw-chart-stats');
            const panel = row?.parentElement;
            const range = [...(panel?.children ?? [])].find((el) => el.querySelector('input[type="date"]'));
            const chart = document.querySelector('#mwi-nw-chart-canvas')?.parentElement;
            return { self: [panel], inside: [row, range, chart] };
        },
    },
    {
        commit: '1e75c1d1b',
        what: 'enhancement tracker title',
        source: 'src/features/enhancement/enhancement-ui.js',
        view: 'phone',
        fault: () => {
            const title = document.querySelector('#enhancementPanelHeader span');
            return title && title.scrollWidth - title.clientWidth;
        },
        touched: () => ({ self: [], inside: [document.querySelector('#enhancementPanelHeader')] }),
    },
    {
        commit: 'c71f32bd2',
        what: 'trigger editor',
        source: 'src/features/combat-sim/sim-editor.js',
        test: 'src/features/combat-sim/sim-editor-trigger-warning.test.js',
        view: 'narrow',
        fault: () => {
            const r = document.querySelector('#mwi-csim-trigger-editor')?.getBoundingClientRect();
            return r && Math.max(-r.left, r.right - window.innerWidth);
        },
        touched: () => ({ self: [document.querySelector('#mwi-csim-trigger-editor')], inside: [] }),
    },
    {
        commit: '0fbb6db0e',
        what: 'best items title',
        source: 'src/features/alchemy/alchemy-best-items.js',
        test: 'src/features/alchemy/alchemy-best-items-keeplist.test.js',
        view: 'phone',
        fault: () => {
            const title = document.querySelector('.mwi-best-hdr-title');
            return title && title.scrollWidth - title.clientWidth;
        },
        touched: () => ({ self: [], inside: [document.querySelector('.mwi-best-hdr')] }),
    },
    {
        commit: '5e45512de',
        what: 'best items table',
        // Swapped out by the precondition, before any check ran on it (2026-12-28): the items on these pages are named
        // "a" and "hood", so the table fits either way (0 px past its margin on all of them)
        swapped: true,
        source: 'src/features/alchemy/alchemy-best-items.js',
        test: 'src/features/alchemy/alchemy-best-items.per-action.test.js',
        view: 'phone',
        fault: () => {
            const table = document.querySelector('.mwi-best-hdr')?.parentElement.querySelector('table');
            if (!table) return null;
            const box = table.parentElement;
            const style = getComputedStyle(box);
            const edge =
                box.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
            return table.getBoundingClientRect().right - edge;
        },
        touched: () => {
            const table = document.querySelector('.mwi-best-hdr')?.parentElement.querySelector('table');
            return { self: [table?.parentElement], inside: [table] };
        },
    },
    {
        commit: '367cfdf14',
        what: 'skilling optimizer results',
        source: 'src/features/skilling-optimizer/skilling-optimizer-ui.js',
        // Its own lines no longer come out cleanly, so the phone rules are switched off by hand
        mutation: { find: '@media (max-width: 480px) {', replace: '@media (max-width: 0px) {' },
        test: /^src\/features\/skilling-optimizer\/skilling-optimizer-ui\.[\w-]+\.test\.js$/,
        view: 'phone',
        fault: () => {
            const rows = [...document.querySelectorAll('.toolasha-opt-result-row')];
            if (!rows.length) return null;
            const past = (row, el) => el.getBoundingClientRect().right - row.getBoundingClientRect().right;
            return Math.max(...rows.flatMap((row) => [...row.querySelectorAll('*')].map((el) => past(row, el))), 0);
        },
        touched: () => ({ self: [], inside: [...document.querySelectorAll('.toolasha-opt-result-row')] }),
    },
];

/** `file` of `main` with one commit's own changes to it taken out again, worked out beside the checkout, not in it */
function withoutFix({ commit, source: file, mutation }) {
    if (mutation) {
        const text = git('show', `${MAIN}:${file}`);
        if (text.split(mutation.find).length !== 2) throw new Error(`replay lab: ${commit}: not found exactly once`);
        return text.replace(mutation.find, mutation.replace);
    }
    const index = join(LAB, `index-${commit}`);
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const run = (args, input) =>
        execFileSync('git', args, { cwd: ROOT, env, input, encoding: 'utf8', maxBuffer: 1 << 28 });
    run(['read-tree', MAIN]);
    run(['apply', '--cached', '-R', '-'], git('diff', `${commit}^`, commit, '--', file));
    const text = run(['show', `:${file}`]);
    rmSync(index, { force: true });
    if (text === git('show', `${MAIN}:${file}`)) throw new Error(`replay lab: ${commit} put nothing back`);
    return text;
}

const bugFolder = (bug, side) => join(LAB, 'pages', `${bug.commit}-${side}`);

/** Build both sides of every bug, one test file and one worker at a time */
async function buildBugs(only = '') {
    const dir = tree(MAIN);
    for (const bug of BUGS.filter(({ commit }) => commit.startsWith(only))) {
        const folder = bug.source.slice(0, bug.source.lastIndexOf('/') + 1);
        const tests =
            bug.test instanceof RegExp
                ? readdirSync(join(dir, folder))
                      .map((name) => folder + name)
                      .filter((name) => bug.test.test(name))
                : [bug.test ?? bug.source.replace(/\.js$/, '.test.js')];
        const now = git('show', `${MAIN}:${bug.source}`);
        for (const side of ['before', 'after']) {
            writeFileSync(join(dir, bug.source), side === 'before' ? withoutFix(bug) : now);
            try {
                const options = { view: VIEWS[bug.view], out: bugFolder(bug, side), root: dir, workers: 1 };
                const { pages, summary } = await harvest(tests, options);
                console.log(`${bug.commit} ${side}: ${pages.length} pages (${summary})`);
            } finally {
                writeFileSync(join(dir, bug.source), now);
            }
        }
    }
}

/** Both sides of a bug, page by page; a pair that is the same on both sides can show nothing and is left out */
function pairs(bug) {
    const after = new Map(readPages(bugFolder(bug, 'after')).map((page) => [page.scene, page]));
    const both = readPages(bugFolder(bug, 'before')).map((page) => ({ before: page, after: after.get(page.scene) }));
    const known = new Set();
    const differ = both.filter(({ before, after: other }) => {
        const key = other && hash(before.styles + before.body + other.styles + other.body);
        if (!other || before.styles + before.body === other.styles + other.body || known.has(key)) return false;
        return known.add(key);
    });
    return { all: both.length, differ };
}

/** Does each before page hold its fault at all? Runs before any check is run on it. */
async function precondition(lab, only = '') {
    for (const bug of BUGS.filter(({ commit }) => commit.startsWith(only))) {
        const { all, differ } = pairs(bug);
        const seen = { before: [], after: [] };
        for (const pair of differ) {
            for (const side of ['before', 'after']) {
                const tab = await lab.put(pair[side], VIEWS[bug.view]);
                const px = await tab.run(bug.fault);
                if (px !== null && px !== undefined) seen[side].push(Math.round(px * 10) / 10);
            }
        }
        const line = (list) =>
            `${list.filter((px) => px > 1).length} of ${list.length} pages, worst ${Math.max(...list, 0)} px`;
        console.log(
            `${bug.commit} ${bug.what}: ${all} pages, ${differ.length} distinct that differ; fault before: ${line(seen.before)}; after: ${line(seen.after)}`
        );
    }
    console.log(doorLine(await lab.stop()));
}

/** The other pass line: flags on every distinct page of these panels as `main` has them, each in its bug's view */
async function mainFlags(lab) {
    let count = 0;
    const places = new Map();
    for (const bug of BUGS) {
        const each = distinct(readPages(bugFolder(bug, 'after')));
        count += each.length;
        let own = 0;
        for (const page of each) {
            const { rows } = await lab.draw(page, VIEWS[bug.view]);
            for (const row of rows.filter((one) => !one.listed)) {
                own++;
                const key = `${bug.what} ${row.check} ${row.side ?? ''} ${bare(row.path)}`;
                places.set(key, { row, pages: (places.get(key)?.pages ?? 0) + 1 });
            }
        }
        console.log(`${bug.what}: ${each.length} distinct pages, ${own} flags`);
    }
    for (const { row, pages } of places.values()) console.log(`  [${pages} pages] ${show(row)}\n      ${row.scene}`);
    const flags = [...places.values()].reduce((sum, { pages }) => sum + pages, 0);
    console.log(
        `${flags} flags at ${places.size} places on ${count} pages: ${((flags / count) * 10).toFixed(2)} per 10 pages, before any is explained`
    );
    console.log(doorLine(await lab.stop()));
}

const bare = (path) => path.replace(/:nth\([^)]*\)/g, '');
const same = (row, other) =>
    row.check === other.check && row.side === other.side && samePlace(row.path, other.path) !== null;

/** The test itself: a catch is a flag on a touched element of a before page that its after page does not have */
async function bugs(lab) {
    const start = Date.now();
    let caught = 0;
    let drawn = 0;
    const five = BUGS.filter((bug) => !bug.swapped);
    for (const bug of five) {
        const { differ } = pairs(bug);
        const catches = new Map();
        const elsewhere = new Map();
        const stays = new Map();
        const add = (map, row) => {
            const key = `${row.check} ${row.side ?? ''} ${bare(row.path)}`;
            const known = map.get(key);
            map.set(key, { row: !known || row.by > known.row.by ? row : known.row, pages: (known?.pages ?? 0) + 1 });
        };
        for (const pair of differ) {
            const before = await lab.draw(pair.before, VIEWS[bug.view]);
            // As text: the page's policy allows no evaluated strings, the debugger is not bound by it
            const touched = await before.tab.run(`async () => {
                const { pathsOf } = await import('/checks.js');
                const { self, inside } = (${bug.touched})();
                return { self: pathsOf(document, self), inside: pathsOf(document, inside) };
            }`);
            const after = await lab.draw(pair.after, VIEWS[bug.view]);
            drawn += 2;
            const flags = (rows) => rows.filter((row) => !row.listed);
            for (const row of flags(after.rows)) add(stays, row);
            for (const row of flags(before.rows)) {
                if (flags(after.rows).some((other) => same(row, other))) continue;
                const at = [row.path, row.what].filter(Boolean).map(bare);
                const own = touched.self.map(bare).includes(at[0]);
                const held = touched.inside
                    .map(bare)
                    .some((path) => at.some((one) => one === path || one.startsWith(`${path} > `)));
                add(own || held ? catches : elsewhere, row);
            }
        }
        if (catches.size) caught++;
        const list = (map) =>
            [...map.values()]
                .map(({ row, pages }) => `\n    [${pages} pages] ${show(row)}\n      ${row.scene}`)
                .join('');
        console.log(
            `\n${catches.size ? 'CAUGHT' : 'MISSED'} ${bug.commit} ${bug.what} (${differ.length} page pairs)${list(catches)}`
        );
        if (elsewhere.size) console.log(`  gone with the fix, but not on what it touched:${list(elsewhere)}`);
        console.log(
            `  flags left on the after pages: ${[...stays.values()].reduce((sum, { pages }) => sum + pages, 0)} at ${stays.size} places${list(stays)}`
        );
    }
    console.log(
        `\n${caught} of ${five.length} caught; pass line 4. ${drawn} pages drawn in ${((Date.now() - start) / 1000).toFixed(1)} s`
    );
    console.log(doorLine(await lab.stop()));
    if (caught < 4) process.exitCode = 1;
}

async function picture(lab, folder, viewName, wanted) {
    const dir = join(LAB, 'pages', folder);
    const saved = readPages(dir).find((page) => page.scene.includes(wanted));
    if (!saved) throw new Error(`no page named like "${wanted}"`);
    const { rows, tab } = await lab.draw(saved, VIEWS[viewName]);
    const file = join(LAB, `${hash(saved.scene + viewName + folder)}.png`);
    writeFileSync(file, await tab.picture());
    console.log(
        `${saved.scene}\n${rows
            .filter((row) => !row.listed)
            .map(show)
            .join('\n')}\n${file}`
    );
    await lab.stop();
}

/** Whatever goes wrong, the browser started here is ended */
async function withLab(work) {
    const lab = await openLab();
    let ended = false;
    const end = lab.stop;
    lab.stop = () => ((ended = true), end());
    try {
        return await work(lab);
    } finally {
        if (!ended) await lab.stop();
    }
}

const [command = 'all', ...rest] = argv;
if (command === 'all') {
    await buildBugs();
    for (const step of [fixtures, precondition, bugs, mainFlags]) {
        console.log(`\n=== ${step.name}`);
        await withLab((lab) => step(lab));
    }
} else if (command === 'fixtures') await withLab(fixtures);
else if (command === 'panels') await withLab((lab) => panels(lab, rest[0] ?? '1/2', rest[1] === 'saved'));
else if (command === 'build') await buildBugs(rest[0]);
else if (command === 'precondition') await withLab((lab) => precondition(lab, rest[0]));
else if (command === 'bugs') await withLab(bugs);
else if (command === 'main') await withLab(mainFlags);
else if (command === 'picture') await withLab((lab) => picture(lab, ...rest));
else throw new Error(`unknown: ${command}; run from ${relative(process.cwd(), ROOT) || '.'}`);
