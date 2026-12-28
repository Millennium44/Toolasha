/**
 * Package R2's own proof: does `openScene` start the whole script, refuse everything that is not a start, and keep the
 * network shut? In Chrome or Firefox, one page at a time.
 *
 *   node scripts/replay-lab/live-test.mjs [<build>] [<static game data .json>] [--browser chrome|firefox]
 *
 * Pictures and the pages compared go to the ignored `.cache/replay-lab/live-test`.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChrome } from './browser-chrome.mjs';
import { openTrap, VIEWS } from './browser-common.mjs';
import { openFirefox } from './browser-firefox.mjs';
import { serveScenes } from './serve.mjs';
import { pictureDiff } from './sheet.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OUT = join(ROOT, '.cache', 'replay-lab', 'live-test');
/** Months from the day this is run on, so that a real date on the page would show */
const NOW = Date.UTC(2027, 3, 14, 12, 0, 0);

const commonDir = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
const MAIN = resolve(execFileSync('git', commonDir, { cwd: ROOT, encoding: 'utf8' }).trim(), '..');
const find = (...parts) => [ROOT, MAIN].map((dir) => join(dir, ...parts)).find((path) => existsSync(path));
const argv = process.argv.slice(2);
const named = argv.indexOf('--browser');
const ENGINE = named < 0 ? 'chrome' : argv.splice(named, 2)[1];
const openBrowser = { chrome: openChrome, firefox: openFirefox }[ENGINE];
if (!openBrowser) throw new Error(`no browser ${ENGINE}: chrome or firefox`);
const [build = find('dist'), dataFile = find('dist', 'live-icd.json')] = argv;
const cacheDir = find('.cache', 'game-bundle', 'index.html')?.slice(0, -'/index.html'.length);
if (!build || !dataFile || !cacheDir) throw new Error('replay lab: a build, the static game data or the game styles');

const gameData = JSON.parse(readFileSync(dataFile, 'utf8'));

/** Made up here, and enough to start. The real scenes' logins are another package's. */
const ID = 900001;
const skill = (skillHrid, level, experience) => ({ characterID: ID, skillHrid, level, experience });
const item = (id, hrid, count, place = 'inventory', enhancementLevel = 0) => ({
    id,
    characterID: ID,
    itemLocationHrid: `/item_locations/${place}`,
    itemHrid: `/items/${hrid}`,
    enhancementLevel,
    count,
    hash: `${ID}::/item_locations/${place}::/items/${hrid}::${enhancementLevel}`,
});
const login = {
    character: { id: ID, name: 'MadeUpOne', gameMode: 'standard', createdAt: '2026-01-01T00:00:00Z' },
    characterInfo: { offlineHourCap: 20, taskSlotCap: 8, taskCooldownHours: 8 },
    characterSetting: {},
    characterSkills: Object.keys(gameData.skillDetailMap).map((hrid) => skill(hrid, 50, 180_000)),
    characterItems: [
        item(1, 'coin', 1_234_567),
        item(2, 'milk', 300),
        item(3, 'cheese_sword', 1, 'main_hand', 5),
        item(4, 'cheese_sword', 2, 'inventory', 5),
    ],
    characterActions: [],
    characterQuests: [],
    characterAbilities: [],
    characterHouseRoomMap: {},
    characterLoadoutMap: {},
    characterBuffs: [],
    actionTypeDrinkSlotsMap: {},
    actionTypeFoodSlotsMap: {},
    myMarketListings: [],
    communityBuffs: [],
    combatUnit: { combatDetails: { combatStats: {} } },
    guildActionTypeBuffsMap: {},
    currentTimestamp: new Date(NOW).toISOString(),
};
const prices = {
    timestamp: NOW / 1000 - 600,
    marketData: { '/items/milk': { 0: { a: 120, b: 110 } }, '/items/cheese_sword': { 0: { a: 900, b: 800 } } },
};
// Off by default, so a start on defaults cannot pass for this one
const settings = { networth: true, whatsNew_newDefaultsOff: true };
/** One reading every twelve hours for a month, in the one array an old build kept them in */
const readings = Array.from({ length: 60 }, (_, day) => ({
    t: NOW - (60 - day) * 43_200_000,
    total: 1e9 + day * 3e7 + (day % 7) * 5e7,
    gold: 1e8 + day * 1e6,
}));
const history = { networthHistory: { [`networth_${ID}`]: readings } };
const healthy = { id: 'healthy', now: NOW, gameData, login, prices, settings };

let wrong = 0;
const check = (ok, what, more = '') => {
    if (!ok) wrong++;
    console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}${more ? `\n        ${more}` : ''}`);
};

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const labs = [];
const lab = async (from) => {
    const made = await serveScenes({ cacheDir, build: from });
    labs.push(made);
    return made;
};
const main = await lab(build);
console.log(`build ${main.build.version} (${main.build.hash}), ${main.build.files.size} files. ${main.build.notes}`);

/** A copy of the build with a line added to one library: how a broken script is made */
const broken = (name, library, line, front = false) => {
    const dir = join(OUT, 'builds', name);
    cpSync(join(build, 'libraries'), join(dir, 'libraries'), { recursive: true });
    cpSync(join(build, 'Toolasha.user.js'), join(dir, 'Toolasha.user.js'));
    const file = join(dir, 'libraries', `toolasha-${library}.js`);
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, front ? `${line}\n${text}` : `${text}\n${line}`);
    return lab(dir);
};

/** Ports of 127.0.0.1 that are this test's own, beside the scenes' */
const ownPorts = new Set();

/** One browser with its trap; `stop` also reads the browser's own log of where it connected */
const browser = async () => {
    const trap = await openTrap();
    const chrome = await openBrowser({ scratch: OUT, trapPort: trap.port });
    const stop = async () => {
        const { reached, others, killed, left } = await chrome.stop();
        // What Firefox says of the processes: the ones that ran before, and its own that had to be ended or stayed
        if (others) {
            console.log(
                `      stop: others ${JSON.stringify(others)}, killed ${JSON.stringify(killed)}, left ${JSON.stringify(left)}`
            );
            check(!others.gone.length && !left.length, 'no Firefox that ran before is gone, none of ours is left');
        }
        await trap.stop();
        const known = [trap.port, ...ownPorts, ...labs.flatMap(({ ports }) => [...ports])];
        const own = new Set(known.map((port) => `127.0.0.1:${port}`));
        // A refused attempt also logs its end, which names no address; its start, listed beside it, does
        const beyond = reached?.filter((line) => line.includes(' ') && !own.has(line.split(' ').pop())) ?? null;
        return { trapped: trap.asked, beyond };
    };
    return { ...chrome, stop };
};

const refusal = async (from, scene, options, view = VIEWS.desktop) => {
    const page = await chrome.page(view);
    try {
        const open = await from.openScene(page, scene, options);
        await open.close();
        return { kind: 'STARTED', reason: '' };
    } catch (error) {
        return error;
    } finally {
        await page.close();
    }
};

/** The page as it stands, for comparing two runs: its whole tree and its picture */
const look = async (open) => ({
    html: (await open.run(() => document.documentElement.outerHTML)).replaceAll(open.url, 'http://lab/'),
    picture: (await open.picture()).toString('base64'),
    status: await open.status(),
});

const run = async (scene, view, from = main) => {
    const page = await chrome.page(view);
    const open = await from.openScene(page, scene);
    const after = await open.settle();
    return { page, open, after, end: async () => (await open.close(), await page.close()) };
};

const doors = [];
let chrome = await browser();
const proof = async () => {
    // ---- The same scene in two browsers ----
    const seen = {};
    for (const round of ['first', 'second']) {
        if (round === 'second') {
            doors.push(await chrome.stop());
            chrome = await browser();
        }
        for (const view of [VIEWS.desktop, VIEWS.phone]) {
            const { open, end } = await run({ ...healthy, records: history }, view);
            const started = await open.status();
            const heights = await open.run(
                async (names) => {
                    for (const name of names) {
                        void window.Toolasha.Utils.commandRegistry
                            .registeredCommands()
                            .find((c) => c.name === name)
                            .run();
                        await new Promise((done) => setTimeout(done, 700));
                    }
                    const [chart] = Object.values(window.Chart.instances);
                    return chart.getSortedVisibleDatasetMetas()[0].data.map(({ y }) => Math.round(y));
                },
                ['Craft & Enhance', 'Net worth history']
            );
            const now = { ...(await look(open)), status: started };
            writeFileSync(join(OUT, `${round}-${view.name}.html`), now.html);
            writeFileSync(join(OUT, `${round}-${view.name}.png`), Buffer.from(now.picture, 'base64'));
            const { marks, refused, answered, errors, toasts, game } = now.status;
            const { at } = marks.find(({ name }) => name === 'startup:complete');
            console.log(`      ${round} ${view.name}: resolved after ${open.startMs} ms, startup:complete at ${at} ms`);
            const first = (seen[view.name] ??= now);
            if (first === now) {
                const quiet = !refused.length && !errors.length && !toasts.length;
                check(
                    quiet,
                    `${view.name}: starts with no error, notice or refused request`,
                    JSON.stringify(now.status)
                );
                check(new Set(heights).size > 5, `${view.name}: the chart is drawn, not stopped at its first frame`);
                check(answered.length === 2, `${view.name}: prices and picture list were asked for and answered`);
                check(
                    game.heard.length === 1 && !game.sent && !game.closes,
                    `${view.name}: the socket was only listened to`
                );
            } else {
                const same = (part) => JSON.stringify(first[part]) === JSON.stringify(now[part]);
                check(
                    same('html'),
                    `${view.name}: a second browser gives the same page (${now.html.length} characters)`
                );
                // Chrome writes the same bytes twice; Firefox is held to the pixels, as the sheet holds it
                const pixels = () =>
                    pictureDiff(Buffer.from(first.picture, 'base64'), Buffer.from(now.picture, 'base64'));
                const alike = ENGINE === 'firefox' ? !pixels().changed : same('picture');
                check(alike, `${view.name}: and the same picture`);
            }
            await end();
        }
    }

    // ---- What a started page is ----
    {
        const { open, end } = await run(healthy, VIEWS.desktop);
        const page = await open.run(async () => {
            const { Core, Utils } = window.Toolasha;
            await new Promise((done) => setTimeout(done, 50));
            return {
                clock: [Date.now(), new Date().getTime(), new Date(5).getTime(), new Date() instanceof Date],
                early: !Core.webSocketHook.attachedAfterSocketOpen,
                commands: Utils.commandRegistry.registeredCommands().length,
                price: Core.marketAPI.getPrice('/items/milk'),
                setting: Core.config.getSetting('whatsNew_newDefaultsOff'),
            };
        });
        check(
            JSON.stringify(page.clock) === JSON.stringify([NOW, NOW, 5, true]),
            'the clock stands at the scene’s moment'
        );
        check(page.early, 'the script was on the socket before it opened');
        check(
            page.commands > 40 && page.price?.ask === 120 && page.setting === true,
            'commands, prices, settings are there'
        );
        const milk = () =>
            window.Toolasha.Core.dataManager.getInventory().find((i) => i.itemHrid === '/items/milk').count;
        const before = await open.run(milk);
        await open.send({ type: 'items_updated', endCharacterItems: [item(2, 'milk', 301)] });
        const after = await open.run(milk);
        check(before === 300 && after === 301, 'a message sent later is heard: 300 milk, then 301');
        await open.setClock(NOW + 3_600_000);
        check((await open.run(() => Date.now())) === NOW + 3_600_000, 'the clock moves when it is told to');
        await end();
    }

    // ---- Storage: filled before the start, and a scene's own ----
    {
        const { open, end } = await run({ ...healthy, id: 'history', records: history }, VIEWS.desktop);
        const kept = await open.run(async () => {
            const { storage } = window.Toolasha.Core;
            const read = JSON.stringify(await storage.getAll('networthHistory')).match(/"total":1000000000\b/g) ?? [];
            await storage.set('left-behind', 1, 'settings', true);
            localStorage.setItem('left-behind', '1');
            return read;
        });
        // Its own reader took the old array over into the form it has now
        check(kept.length === 1, 'a seeded record is read by the script', JSON.stringify(kept));
        await end();
        const next = await run(healthy, VIEWS.desktop);
        const left = await next.open.run(async () => [
            await window.Toolasha.Core.storage.get('left-behind', 'settings', null),
            Object.keys(localStorage).filter((key) => key === 'left-behind').length,
            JSON.stringify(await window.Toolasha.Core.storage.getAll('networthHistory')).includes('"total":1000000000'),
        ]);
        check(JSON.stringify(left) === '[null,0,false]', 'the next scene sees none of it', JSON.stringify(left));
        await next.end();
    }

    // ---- Every way it is not a start. Each names its reason, and differs in one thing from a scene that starts ----
    const refuses = async (what, kind, reason, ...given) => {
        const from = performance.now();
        const error = await refusal(...given);
        const seconds = ((performance.now() - from) / 1000).toFixed(1);
        check(error.kind === kind && reason.test(error.message), `refused after ${seconds} s: ${what}`, error.message);
    };
    const fault = "throw new Error('made-up fault');";
    const patched = (path) => `${path} = () => { ${fault} };`;
    await refuses(
        'a library throws',
        'script',
        /made-up fault/,
        await broken('throws', 'market', fault, true),
        healthy
    );
    await refuses(
        'the start itself throws',
        'script',
        /Feature initialization failed.*made-up fault/,
        await broken('start', 'ui', patched('Toolasha.UI.whatsNew.applyPolicy')),
        healthy
    );
    await refuses(
        'one feature fails, startup:complete is reached',
        'script',
        /1 feature\(s\) failed to initialize.*made-up fault/,
        await broken('feature', 'market', patched('Toolasha.Market.networthFeature.initialize')),
        healthy
    );
    const stuck = await broken('stuck', 'market', 'for (;;);', true);
    await refuses('a library never ends', 'late', /never reached startup:complete in 8 s/, stuck, healthy, {
        limit: 8000,
    });
    await refuses('nothing saved', 'question', /asked "Welcome to/, main, {
        ...healthy,
        id: 'first run',
        firstRun: true,
    });
    const nameless = { ...healthy, id: 'nameless', login: { ...login, character: { id: ID } } };
    await refuses('a login the script refuses', 'late', /last mark: config:loaded; login read/, main, nameless, {
        limit: 8000,
    });
    const noSetting = { ...healthy, settings: { noSuchSetting: true } };
    await refuses('a setting this build has not', 'script', /no setting noSuchSetting/, main, noSetting);
    const noStore = { ...healthy, records: { noSuchStore: { a: 1 } } };
    await refuses('a store this build has not', 'script', /no store noSuchStore/, main, noStore);
    const badPrices = { ...healthy, prices: { marketData: null } };
    await refuses('prices the script cannot take in', 'late', /never took in its prices/, main, badPrices, {
        limit: 8000,
    });
    const mouse = await refusal(main, healthy, {}, { ...VIEWS.phone, touch: false });
    check(mouse.kind === 'STARTED', 'a mouse page of phone size starts when it is asked for as one');
    // Two that are seen only once the page has settled
    const asks = { ...history, settings: { toolasha_forkBackupPrompted: false } };
    const idle = await broken('idle', 'market', 'Toolasha.Market.networthFeature.initialize = () => {};');
    for (const [what, kind, reason, from, scene] of [
        ['a question asked after the start', 'question', /asked "Back up/, main, { ...healthy, records: asks }],
        ['a feature that starts and draws nothing', 'script', /Net Worth/, idle, healthy],
    ]) {
        const page = await chrome.page(VIEWS.desktop);
        const open = await from.openScene(page, scene);
        const error = await open.settle().catch((thrown) => thrown);
        check(error.kind === kind && reason.test(error.message), `refused by settle(): ${what}`, error.message);
        await open.close();
        await page.close();
    }
    {
        const page = await chrome.page(VIEWS.desktop);
        const open = await idle.openScene(page, { ...healthy, undrawn: ['networth'] });
        const after = await open.settle().catch((thrown) => thrown);
        check(after.done === true, 'and let pass when the scene names that feature');
        await open.close();
        await page.close();
    }

    // ---- The door ----
    {
        // Beside ours, on this computer: another address, and another port of our own
        const outside = [];
        for (const host of ['127.0.0.2', '127.0.0.1']) {
            const hits = { connections: 0, requests: 0 };
            const server = createServer((request, response) => (hits.requests++, response.end('reached')));
            server.on('connection', () => hits.connections++);
            await new Promise((done) => server.listen(0, host, done));
            const url = `http://${host}:${server.address().port}/`;
            // Each must be there to be missed
            check((await (await fetch(url)).text()) === 'reached', `a second server answers at ${url}`);
            Object.assign(hits, { connections: 0, requests: 0 });
            outside.push({ server, url, hits });
        }
        const { open, end } = await run(healthy, VIEWS.desktop);
        const targets = [...outside.map(({ url }) => url), 'http://192.0.2.1/', 'https://api.milkywayidle.com/'];
        const got = await open.run(async (urls) => {
            const { native } = window.replayLab;
            const wait = (work) => Promise.race([work, new Promise((done) => setTimeout(done, 3000, null))]);
            const element = (tag, property, url) =>
                new Promise((done) => {
                    const node = document.createElement(tag);
                    if (tag === 'link') node.rel = 'stylesheet';
                    node.onload = () => done(tag);
                    node.onerror = () => done(null);
                    node[property] = url;
                    document.head.appendChild(node);
                });
            const socket = (Kind, url) =>
                new Promise((done) => {
                    const made = new Kind(url.replace('http', 'ws'));
                    made.onopen = () => done('socket');
                    made.onerror = () => done(null);
                });
            const tries = {
                fetch: (url) => window.fetch(url, { mode: 'no-cors' }),
                'real fetch': (url) => native.fetch(url, { mode: 'no-cors' }),
                'GM request': (url) =>
                    new Promise((done) => GM_xmlhttpRequest({ url, onload: done, onerror: () => done(null) })),
                XHR: (url) =>
                    new Promise((done) => {
                        const request = new XMLHttpRequest();
                        request.onload = () => done('XHR');
                        request.onerror = () => done(null);
                        request.open('GET', url);
                        request.send();
                    }),
                socket: (url) => socket(window.WebSocket, url),
                'real socket': (url) => socket(native.WebSocket, url),
                image: (url) => element('img', 'src', url),
                script: (url) => element('script', 'src', url),
                style: (url) => element('link', 'href', url),
                frame: (url) => {
                    void element('iframe', 'src', url);
                },
                beacon: (url) => void navigator.sendBeacon(url, 'x'),
                events: (url) =>
                    new Promise((done) => {
                        const source = new EventSource(url);
                        source.onopen = () => done('events');
                        source.onerror = () => done(null);
                    }),
                window: (url) => window.open(url),
            };
            const before = window.replayLab.status().refused.length;
            const reached = [];
            const silent = [];
            for (const [way, go] of Object.entries(tries)) {
                const counted = window.replayLab.status().refused.length;
                for (const url of urls) {
                    const answer = await wait((async () => go(url))().catch(() => null));
                    if (answer) reached.push(`${way} ${url}`);
                }
                await new Promise((done) => setTimeout(done, 100));
                const more = window.replayLab.status().refused.length - counted;
                if (more < urls.length) silent.push(`${way}: ${more} of ${urls.length}`);
            }
            const refused = window.replayLab.status().refused.slice(before);
            return { reached, silent, refused: refused.length, by: [...new Set(refused.map(({ by }) => by))] };
        }, targets);
        check(
            got.reached.length === 0,
            'thirteen ways out, four addresses each: none answered',
            got.reached.join(', ')
        );
        check(
            got.silent.length === 0,
            `each one counted (${got.refused}: ${got.by.join(', ')})`,
            got.silent.join('; ')
        );
        // A worker's refusals stay in the worker: shut in, but not on the page's count
        const fromWorker = await open.run(
            (urls) =>
                new Promise((done) => {
                    const code = `Promise.all(${JSON.stringify(urls)}.map((url) =>
                    fetch(url, { mode: 'no-cors' }).then(() => url, () => null))).then((all) => postMessage(all))`;
                    const worker = new Worker(URL.createObjectURL(new Blob([code])));
                    worker.onmessage = ({ data }) => done(data.filter(Boolean));
                    worker.onerror = () => done(['the worker did not start']);
                }),
            targets
        );
        check(fromWorker.length === 0, 'nor does a worker get out', fromWorker.join(', '));
        const [other, port] = outside.map(({ hits }) => hits);
        check(
            other.connections === 0 && other.requests === 0,
            'the server at the other address saw no connection at all'
        );
        // Chrome opens a line to a frame's address before it reads the policy that forbids the frame. To any other
        // address that line ends in the trap; to a port of 127.0.0.1 it opens, and nothing is ever said on it.
        check(port.requests === 0, `the other port of 127.0.0.1 saw no request (${port.connections} empty connection)`);
        ownPorts.add(Number(new URL(outside[1].url).port));
        await end();
        for (const { server } of outside)
            await new Promise((done) => (server.closeAllConnections(), server.close(done)));
    }
};
try {
    await proof();
} finally {
    // Whatever went wrong, no browser or server is left running
    doors.push(await chrome.stop());
    for (const made of labs) await made.stop();
}
for (const { trapped, beyond } of doors) {
    check(
        beyond?.length === 0,
        `${ENGINE}'s own log: nothing beyond 127.0.0.1 and our ports`,
        beyond?.join(', ') ?? 'NO LOG'
    );
    const hosts = [...new Set(trapped.map((line) => line.match(/[\w-]+(\.[\w-]+)+/)?.[0]))];
    check(
        !trapped.length,
        `the trap turned nothing of ${ENGINE} itself away`,
        `${trapped.length}: ${hosts.join(', ')}`
    );
}
check(main.missing.size === 0, 'the page asked its own server for nothing it has not', [...main.missing].join(', '));
rmSync(join(OUT, 'builds'), { recursive: true, force: true });
console.log(wrong ? `${wrong} WRONG` : 'all as they should be');
process.exitCode = wrong ? 1 : 0;
