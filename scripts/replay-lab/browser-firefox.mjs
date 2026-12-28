/**
 * The installed Firefox, driven by its remote port (WebDriver BiDi): its own fresh profile, no window, no network.
 * Same interface as `browser-chrome.mjs`, so a runner takes either.
 *
 * Never the player's Firefox, which may be running a game tab: the profile folder is new each time, `-no-remote` keeps
 * the two apart, and a process is stopped only by its own id and only when it is the one started here or a child of it.
 *
 * A phone is a pointer setting of the whole profile in Firefox, not of one tab, so a phone page and a desktop page come
 * from two browsers. One without open pages is ended before the other starts.
 *
 * This is Firefox on Windows. It is not Firefox for Android.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertView, connect, readView, startProcess, stopProcess } from './browser-common.mjs';

const PLACES = [
    process.env.REPLAY_LAB_FIREFOX,
    'C:/Program Files/Mozilla Firefox/firefox.exe',
    'C:/Program Files (x86)/Mozilla Firefox/firefox.exe',
];

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** A port of this computer nothing listens on: the discard port */
const NOWHERE = 'http://127.0.0.1:9';

/** PointerCapabilities as Gecko counts them: coarse 1, fine 2, hover 4 */
const FINGER = 1;
const MOUSE = 2 | 4;

/**
 * The profile's settings.
 * @param {number} trapPort - Port of `openTrap()`: the only proxy Firefox is told of
 * @param {boolean} touch - A phone (coarse pointer, touch events) or a mouse
 * @returns {Object<string, boolean|number|string>}
 */
export function profilePrefs(trapPort, touch) {
    const proxy = Object.fromEntries(
        ['http', 'ssl'].flatMap((kind) => [
            [`network.proxy.${kind}`, '127.0.0.1'],
            [`network.proxy.${kind}_port`, trapPort],
        ])
    );
    return {
        ...proxy,
        'network.proxy.type': 1,
        'network.proxy.no_proxies_on': '127.0.0.1',
        // The rest of the loopback addresses goes to the proxy too, as Chrome is told with `<-loopback>`
        'network.proxy.allow_hijacking_localhost': true,
        // Without these two, a request of Firefox's own that the proxy refuses is sent again around it
        'network.proxy.failover_direct': false,
        'network.proxy.allow_bypass': false,
        // Names lead to this computer, and are not asked of a resolver elsewhere
        'network.dns.forceResolve': '127.0.0.1',
        'network.trr.mode': 5,
        'network.dns.disablePrefetch': true,
        'network.prefetch-next': false,
        'network.predictor.enabled': false,
        'network.http.speculative-parallel-limit': 0,
        'network.http.http3.enable': false,
        'network.connectivity-service.enabled': false,
        'network.captive-portal-service.enabled': false,
        // WebRTC is what announces and looks for names on the home network
        'media.peerconnection.enabled': false,
        'media.navigator.enabled': false,
        'dom.presentation.enabled': false,
        'dom.presentation.discovery.enabled': false,
        'browser.casting.enabled': false,
        // Updates
        'app.update.disabledForTesting': true,
        'app.update.auto': false,
        'app.update.background.scheduling.enabled': false,
        'default-browser-agent.enabled': false,
        'extensions.update.enabled': false,
        'extensions.getAddons.cache.enabled': false,
        'extensions.blocklist.enabled': false,
        'extensions.systemAddon.update.url': '',
        'media.gmp-manager.updateEnabled': false,
        'media.gmp-provider.enabled': false,
        'browser.search.update': false,
        // Remote settings, experiments, telemetry, reports
        // Obeyed only with MOZ_REMOTE_SETTINGS_DEVTOOLS set, as `ENVIRONMENT` does
        'services.settings.server': 'data:,#remote-settings-dummy/v1',
        'app.normandy.enabled': false,
        'app.normandy.api_url': '',
        'app.shield.optoutstudies.enabled': false,
        'nimbus.rollouts.enabled': false,
        'toolkit.telemetry.unified': false,
        'toolkit.telemetry.enabled': false,
        'toolkit.telemetry.server': NOWHERE,
        // Pings sent on the way out go by a program of their own, past this profile's proxy
        'toolkit.telemetry.shutdownPingSender.enabled': false,
        'toolkit.telemetry.firstShutdownPing.enabled': false,
        'toolkit.telemetry.newProfilePing.enabled': false,
        'toolkit.telemetry.updatePing.enabled': false,
        'toolkit.telemetry.bhrPing.enabled': false,
        'telemetry.fog.test.localhost_port': -1,
        'datareporting.policy.dataSubmissionEnabled': false,
        'datareporting.healthreport.uploadEnabled': false,
        'datareporting.usage.uploadEnabled': false,
        'breakpad.reportURL': '',
        // Safe browsing
        'browser.safebrowsing.malware.enabled': false,
        'browser.safebrowsing.phishing.enabled': false,
        'browser.safebrowsing.downloads.enabled': false,
        'browser.safebrowsing.blockedURIs.enabled': false,
        'browser.safebrowsing.provider.mozilla.updateURL': '',
        'browser.safebrowsing.provider.google4.updateURL': '',
        // Other calls home
        'dom.push.connection.enabled': false,
        'browser.region.network.url': '',
        'browser.region.update.enabled': false,
        'browser.shell.checkDefaultBrowser': false,
        'browser.aboutwelcome.enabled': false,
        'browser.startup.page': 0,
        'browser.newtabpage.enabled': false,
        'security.OCSP.enabled': 0,
        // The screen: what kind of pointer, and scrollbars that take no room (Chrome runs with them hidden)
        'ui.primaryPointerCapabilities': touch ? FINGER : MOUSE,
        'ui.allPointerCapabilities': touch ? FINGER : MOUSE,
        'dom.w3c_touch_events.enabled': touch ? 1 : 0,
        // On desktop Firefox `ontouchstart` is not there without this, whatever the pref above says
        'dom.w3c_touch_events.legacy_apis.enabled': touch,
        'dom.maxtouchpoints.testing.value': touch ? 5 : 0,
        // `dom.meta-viewport.enabled` stays off: with it `browsingContext.setViewport` never answers (Firefox 162)
        'ui.useOverlayScrollbars': 1,
    };
}

export const userJs = (prefs) =>
    Object.entries(prefs)
        .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`)
        .join('');

/** Runs in the page: the signs of a touch screen that `readView` does not read */
export const readTouch = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
    touch: matchMedia('(pointer: coarse)').matches,
    noHover: matchMedia('(hover: none)').matches,
    events: 'ontouchstart' in window,
});

/** A phone that is still a mouse page, or the other way round, ends the run */
export function assertTouch(actual, view) {
    const wrong = ['width', 'height'].filter((key) => actual[key] !== view[key]);
    for (const key of ['touch', 'noHover', 'events']) if (actual[key] !== view.touch) wrong.push(key);
    if (wrong.length) {
        const [is, asked] = [JSON.stringify(actual), JSON.stringify(view)];
        throw new Error(`replay lab: not the asked screen (${wrong.join(', ')}): page says ${is}, asked for ${asked}`);
    }
}

/** Every process of this computer: `{pid, parent, name, started}` */
export function listProcesses() {
    if (process.platform !== 'win32') throw new Error('replay lab: the Firefox driver runs on Windows only');
    const script =
        '@(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ' +
        'parent = [int]$_.ParentProcessId; name = $_.Name; ' +
        'started = if ($_.CreationDate) { $_.CreationDate.Ticks } else { 0 } } }) | ConvertTo-Json -Compress';
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        maxBuffer: 1 << 26,
        windowsHide: true,
    });
    return JSON.parse(out);
}

const isFirefox = (one) => one.name?.toLowerCase() === 'firefox.exe';

/**
 * Ends one process, if it still is the one that started at `started`. PowerShell takes a handle first, so the id
 * cannot pass to another process between the check and the end.
 * @returns {boolean} false when there was none to end
 */
export function killProcess(pid, started) {
    const script =
        `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { $null = $p.Handle; ` +
        `if ([math]::Abs($p.StartTime.Ticks - ${BigInt(started)}) -lt 10000) { $p.Kill(); 'ended' } }`;
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
    });
    return out.includes('ended');
}

/**
 * The only way this driver ends a process it did not spawn itself. It owns the process this run spawned (`adopt`) and
 * what `claim` finds under it, and nothing else.
 * @param {Object} options
 * @param {Object[]} options.before - The processes that ran before the launch: never owned
 * @param {Function} options.list - `listProcesses`
 * @param {Function} options.kill - `killProcess`
 * @param {number} [options.self] - The id of this program, the parent of what it spawns
 */
export function createGuard({ before, list, kill, self = process.pid }) {
    const foreign = new Set(before.map((one) => `${one.pid}:${one.started}`));
    const newest = before.reduce((most, one) => Math.max(most, one.started), 0);
    const owned = new Map();
    const killed = [];
    const same = (one) => owned.get(one.pid) === one.started;
    /** Takes whatever is under an owned process, by parent id */
    const claim = (table = list()) => {
        for (let grew = true; grew;) {
            grew = false;
            for (const one of table) {
                const from = owned.get(one.parent);
                // A parent id outlives its process: a child cannot be older than its parent
                if (from === undefined || owned.has(one.pid) || one.started < from) continue;
                // The parent's id may be another process's by now: what that one started is not ours
                const holder = table.find((other) => other.pid === one.parent);
                if (holder && holder.started !== from && one.started >= holder.started) continue;
                if (foreign.has(`${one.pid}:${one.started}`)) continue;
                owned.set(one.pid, one.started);
                grew = true;
            }
        }
    };
    return {
        owned,
        killed,
        claim,
        /** The process this program spawned: only while it lives is its id surely still its own */
        adopt(root, table = list()) {
            const top = table.find((one) => one.pid === root);
            if (!top || top.parent !== self || top.started <= newest) return false;
            owned.set(root, top.started);
            claim(table);
            return true;
        },
        /** @returns {boolean} false when it had already ended */
        kill(pid, table = list()) {
            if (!owned.has(pid)) {
                throw new Error(`replay lab: will not stop process ${pid}, which this run did not start`);
            }
            const now = table.find((one) => one.pid === pid);
            if (!now || !same(now) || !kill(pid, owned.get(pid))) return false;
            killed.push({ pid, name: now.name });
            return true;
        },
        left: (table = list()) => table.filter((one) => owned.has(one.pid) && same(one)),
    };
}

/**
 * Are the Firefox processes that ran before still the same ones? `gone` are whole browsers (their first process) that
 * are no longer there, which no run may cause; `children` are tabs' processes that ended, which a browser in use does.
 */
export function compareOthers(before, after) {
    const firefox = before.filter(isFirefox);
    const ids = new Set(firefox.map((one) => one.pid));
    const still = new Set(after.map((one) => `${one.pid}:${one.started}`));
    const ended = firefox.filter((one) => !still.has(`${one.pid}:${one.started}`));
    return {
        roots: firefox.filter((one) => !ids.has(one.parent)).map((one) => one.pid),
        processes: firefox.length,
        gone: ended.filter((one) => !ids.has(one.parent)).map((one) => one.pid),
        children: ended.filter((one) => ids.has(one.parent)).map((one) => one.pid),
    };
}

/**
 * A downloaded update is applied by whichever Firefox of that installation starts next, under a running one.
 * @param {string} [root] - `C:/ProgramData`
 * @returns {?string} The status file of a waiting update
 */
export function waitingUpdate(root = process.env.ProgramData) {
    if (!root || !existsSync(root)) return null;
    for (const vendor of readdirSync(root).filter((name) => name.startsWith('Mozilla'))) {
        const updates = join(root, vendor, 'updates');
        if (!existsSync(updates)) continue;
        for (const install of readdirSync(updates)) {
            const file = join(updates, install, 'updates', '0', 'update.status');
            if (existsSync(file) && /^(pending|applying|applied)/.test(readFileSync(file, 'utf8'))) return file;
        }
    }
    return null;
}

/**
 * What Firefox's own log says left it, one line each as `<kind> <address>:<port>` (or a name asked of the resolver).
 * A UDP socket counts as soon as it appears: the lab's pages need none, so any is worth looking at.
 * @param {string} text - A log of the `nsSocketTransport`, `nsHostResolver` and `UDPSocket` modules
 */
export function addressesInLog(text) {
    const found = new Set();
    const ports = new Map();
    const current = new Map();
    for (const line of text.split('\n')) {
        // The socket thread names the connection (`Init`, later `SendStatus`) before it says where it tries
        const thread = line.match(/^.*?\[([^\]]*)\]:/)?.[1];
        const init = line.match(/nsSocketTransport::Init \[this=(\S+) host=\S*?:(\d+) .*?proxy=(\S*?):(\d+)\]/);
        if (init) ports.set(init[1], init[3] ? init[4] : init[2]);
        const status = line.match(/nsSocketTransport::SendStatus \[this=(\S+) status=4b0007\]/);
        if (status) current.set(thread, status[1]);
        const address = line.match(/trying address: (\S+)/);
        if (address) found.add(`TCP_CONNECT_ATTEMPT ${address[1]}:${ports.get(current.get(thread)) ?? '?'}`);
        const name = line.match(/(?:getaddrinfo|DNS lookup|Resolving)\b[^[]*?host \[([^\]]+)\]/i);
        if (name && !/^(127\.0\.0\.1|localhost|::1)$/.test(name[1])) found.add(`DNS_LOOKUP ${name[1]}`);
        const udp = line.match(/UDPSocket[^\n]*/);
        if (udp) found.add(`UDP_SOCKET ${udp[0].slice(0, 80).trim()}`);
    }
    return [...found];
}

/** The logs of every process of one browser, or null when there is none to read: no proof either way */
function readLog(profile) {
    const files = readdirSync(profile).filter((name) => name.startsWith('net-log'));
    const text = files.map((name) => readFileSync(join(profile, name), 'utf8')).join('\n');
    if (!text.includes('nsSocketTransport::')) return null;
    if (process.env.REPLAY_LAB_KEEP_LOG) writeFileSync(process.env.REPLAY_LAB_KEEP_LOG, text, { flag: 'a' });
    return addressesInLog(text);
}

/** The port Firefox writes into its own profile once it is open */
async function remoteAddress(profile, child) {
    const file = join(profile, 'WebDriverBiDiServer.json');
    for (let tries = 0; tries < 300; tries++) {
        if (child.exitCode !== null) throw new Error(`replay lab: Firefox ended at once (${child.exitCode})`);
        if (existsSync(file)) {
            try {
                const { ws_port: port } = JSON.parse(readFileSync(file, 'utf8'));
                return `ws://127.0.0.1:${port}/session`;
            } catch {
                // Half written
            }
        }
        await Promise.race([pause(100), child.failed]);
    }
    throw new Error('replay lab: Firefox opened no remote port in 30 s');
}

/** What Firefox reads from its environment: no crash reporter, a browser of its own, settings from the profile */
const ENVIRONMENT = { MOZ_CRASHREPORTER_DISABLE: '1', MOZ_NO_REMOTE: '1', MOZ_REMOTE_SETTINGS_DEVTOOLS: '1' };

/** One Firefox with one kind of pointer */
async function launch({ exe, scratch, trapPort, touch, atStart }) {
    const update = waitingUpdate();
    if (update) {
        throw new Error(
            `replay lab: Firefox has an update waiting (${update}); starting one could change the running one`
        );
    }
    const before = listProcesses();
    const profile = mkdtempSync(join(scratch, 'firefox-profile-'));
    writeFileSync(join(profile, 'user.js'), userJs(profilePrefs(trapPort, touch)));
    const args = [
        '--headless',
        '--no-remote',
        // Without it the process started here hands over to another and ends, and there is nothing to stop by id
        '--wait-for-browser',
        '--profile',
        profile,
        '--remote-debugging-port',
        '0',
        '-MOZ_LOG=sync,nsSocketTransport:5,nsHostResolver:5,UDPSocket:5',
        `-MOZ_LOG_FILE=${join(profile, 'net-log')}`,
        'about:blank',
    ];
    const child = startProcess(exe, args, ENVIRONMENT);
    const guard = createGuard({ before, list: listProcesses, kill: killProcess });
    guard.adopt(child.pid);
    // A run that dies on the way out must not leave a browser behind
    const atExit = () => {
        const table = listProcesses();
        guard.claim(table);
        for (const { pid } of guard.left(table)) guard.kill(pid, table);
    };
    process.once('exit', atExit);
    let wire = null;

    const end = async () => {
        process.removeListener('exit', atExit);
        // While the first process is alive, the tree under it can still be followed
        guard.claim();
        await wire?.send('browser.close').catch(() => {});
        wire?.close();
        // Ends the process started here when it does not end by itself
        await stopProcess(child, 15_000);
        await pause(500);
        let table = listProcesses();
        guard.claim(table);
        for (const { pid } of guard.left(table)) guard.kill(pid, table);
        await pause(500);
        table = listProcesses();
        const others = compareOthers(atStart, table);
        if (others.gone.length) {
            console.warn(`replay lab: WARNING: a Firefox that ran before is gone: ${others.gone.join(', ')}`);
        }
        let reached = null;
        try {
            reached = readLog(profile);
        } catch {
            // Unreadable: `reached` stays null, which is no proof, and the caller says so
        }
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        return { reached, others, killed: guard.killed, left: guard.left(table).map((one) => one.pid) };
    };

    try {
        wire = await connect(await remoteAddress(profile, child));
        const { capabilities } = await wire.send('session.new', { capabilities: {} });
        guard.claim();
        if (!guard.owned.has(capabilities['moz:processID'])) {
            throw new Error('replay lab: the browser that answered is not under the process started here');
        }
        await wire.send('session.subscribe', { events: ['network.beforeRequestSent'] });
        const asked = new Map();
        wire.on('network.beforeRequestSent', ({ params }) => asked.get(params.context)?.push(params.request.url));
        const engine = `Firefox/${capabilities.browserVersion}`;
        return { engine, pid: child.pid, wire, asked, pages: 0, touch, end };
    } catch (error) {
        await end();
        throw error;
    }
}

/** One tab of a launched browser, in the shape `browser-chrome.mjs` gives */
async function openTab(browser, view) {
    const { wire } = browser;
    const { context } = await wire.send('browsingContext.create', { type: 'tab' });
    const asked = [];
    browser.asked.set(context, asked);
    browser.pages++;
    const { width, height } = view;
    await wire.send('browsingContext.setViewport', { context, viewport: { width, height }, devicePixelRatio: 1 });

    const run = async (fn, ...args) => {
        const expression = `(async () => JSON.stringify(await (${fn})(...${JSON.stringify(args)})))()`;
        const reply = await wire.send('script.evaluate', {
            expression,
            target: { context },
            awaitPromise: true,
            // As if the player had just pressed: a window the script opens on a press is otherwise blocked
            userActivation: true,
        });
        if (reply.type === 'exception') throw new Error(`in the page: ${reply.exceptionDetails.text}`);
        return reply.result.type === 'string' ? JSON.parse(reply.result.value) : undefined;
    };
    const open = async (url, { sheets = 0 } = {}) => {
        // A tab behind another draws no frames, and the wait below would never end
        await wire.send('browsingContext.activate', { context });
        await wire.send('browsingContext.navigate', { context, url, wait: 'complete' });
        await run(async () => {
            await document.fonts.load('14px Roboto');
            await document.fonts.ready;
            await new Promise((go) => requestAnimationFrame(() => requestAnimationFrame(go)));
        });
        assertTouch(await run(readTouch), view);
        if (sheets) assertView(await run(readView), view, sheets);
    };
    const picture = async () => {
        const { data } = await wire.send('browsingContext.captureScreenshot', { context });
        return Buffer.from(data, 'base64');
    };
    const close = async () => {
        if (!browser.asked.delete(context)) return;
        browser.pages--;
        await wire.send('browsingContext.close', { context });
    };
    return { open, run, picture, asked, close };
}

/**
 * @param {Object} options
 * @param {string} options.scratch - Folder the fresh profiles go in
 * @param {number} options.trapPort - Port of `openTrap()`: the only proxy Firefox is told of
 * @returns {Promise<Object>} `{engine, pid, page(view), stop()}` as `openChrome` gives; `pid` is the process of the
 *   browser started last. `stop()` gives `{reached, others, killed, left}`: where the browsers' logs say they sent to (null:
 *   not readable), how the Firefox processes that ran before stand (`compareOthers`) the processes that had to be killed and own processes still alive.
 */
export async function openFirefox({ scratch, trapPort }) {
    const exe = PLACES.find((place) => place && existsSync(place));
    if (!exe) throw new Error('replay lab: no Firefox found (set REPLAY_LAB_FIREFOX)');
    // The Firefox that was running before this run: what every end is held against
    const atStart = listProcesses().filter(isFirefox);
    const running = new Map();
    const ended = [];
    let pid = null;
    let engine = null;

    const browserFor = async (touch) => {
        if (running.has(touch)) return running.get(touch);
        for (const [kind, other] of running) {
            if (other.pages) continue;
            running.delete(kind);
            ended.push(await other.end());
        }
        const browser = await launch({ exe, scratch, trapPort, touch, atStart });
        running.set(touch, browser);
        ({ pid, engine } = browser);
        return browser;
    };

    await browserFor(false);
    let stopped = null;
    const stop = () =>
        (stopped ??= (async () => {
            for (const [kind, browser] of running) {
                running.delete(kind);
                ended.push(await browser.end());
            }
            const read = ended.every((one) => one.reached);
            return {
                reached: read ? [...new Set(ended.flatMap((one) => one.reached))] : null,
                others: {
                    ...ended.at(-1).others,
                    gone: [...new Set(ended.flatMap((one) => one.others.gone))],
                    children: [...new Set(ended.flatMap((one) => one.others.children))],
                },
                killed: ended.flatMap((one) => one.killed),
                left: ended.flatMap((one) => one.left),
            };
        })());

    return {
        engine,
        get pid() {
            return pid;
        },
        page: async (view) => openTab(await browserFor(view.touch), view),
        stop,
    };
}
