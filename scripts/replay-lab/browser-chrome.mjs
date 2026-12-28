/**
 * The installed Chrome, driven by its debugging port: its own fresh profile, no window, no network.
 * Never the player's Chrome: the profile folder is new each time and only the process started here is stopped.
 */
import {
    copyFileSync,
    createReadStream,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { assertView, connect, readView, startProcess, stopProcess } from './browser-common.mjs';

const PLACES = [
    process.env.REPLAY_LAB_CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
];

const QUIET = [
    'MediaRouter',
    'DialMediaRouteProvider',
    'GlobalMediaControls',
    'OptimizationHints',
    'NetworkTimeServiceQuerying',
    'AutofillServerCommunication',
    'PreconnectToSearchEngine',
    'NetworkPrediction',
    'AimEnabled',
    'AimServerEligibilityEnabled',
    'Translate',
    'InterestFeedContentSuggestions',
    'CertificateTransparencyComponentUpdater',
    'PreconnectToSearch',
    'PreconnectFromKeyedService',
    'SearchEnginePreconnector',
    'SearchEnginePreconnect2',
    'HashPrefixRealTimeLookups',
    'SafeBrowsingHashPrefixRealTimeLookupsSampling',
];

/** What a fresh profile is told before Chrome reads it: no guessing ahead, no safe browsing lookups */
const PREFERENCES = {
    net: { network_prediction_options: 2 },
    safebrowsing: { enabled: false },
    search: { suggest_enabled: false },
    signin: { allowed: false },
};

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** The address Chrome writes into its own profile once its port is open */
async function debuggerAddress(profile, child) {
    const file = join(profile, 'DevToolsActivePort');
    for (let tries = 0; tries < 200; tries++) {
        if (child.exitCode !== null) throw new Error(`replay lab: Chrome ended at once (${child.exitCode})`);
        if (existsSync(file)) {
            const [port, path] = readFileSync(file, 'utf8').split('\n');
            if (path) return `ws://127.0.0.1:${port}${path}`;
        }
        await Promise.race([pause(100), child.failed]);
    }
    throw new Error('replay lab: Chrome opened no debugging port in 20 s');
}

/**
 * Where Chrome's own network log says it connected. Read line by line, one event a line: a run of hours writes more
 * than one string can hold.
 * @param {string} path
 * @returns {Promise<string[]>} Each `TYPE address` once. Throws on a log that is cut short or not one
 */
export async function readNetLog(path) {
    const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
    let names = null;
    let ended = false;
    const events = [];
    const sent = new Set();
    for await (const line of lines) {
        if (!names) {
            const { constants } = JSON.parse(`${line.replace(/,\s*$/, '')}}`);
            names = Object.fromEntries(Object.entries(constants.logEventTypes).map(([name, id]) => [id, name]));
            continue;
        }
        if (/\][,}]?\s*$/.test(line) && !parsed(line.replace(/,\s*$/, ''))) ended = true;
        if (!line.startsWith('{')) continue;
        // The last event carries the end of the list, and of the log when nothing follows it
        const event = [/,\s*$/, /\],?\s*$/, /\]\}\s*$/].map((end) => parsed(line.replace(end, ''))).find(Boolean);
        if (!event) throw new Error('replay lab: a line of the network log is not an event');
        if (names[event.type] === 'UDP_BYTES_SENT') sent.add(event.source.id);
        if (event.params?.address || /^TCP_CONNECT_ATTEMPT$|^UDP_BYTES_SENT$/.test(names[event.type])) {
            if (event.params) events.push(event);
        }
    }
    if (!names || !ended) throw new Error('replay lab: the network log is cut short');
    // Pointing a UDP socket somewhere sends nothing (Chrome's own test for IPv6 does just that): it has to send
    const goes = ({ type, params, source }) =>
        /^TCP_CONNECT_ATTEMPT$|^UDP_BYTES_SENT$/.test(names[type]) || (params.address && sent.has(source.id));
    return [...new Set(events.filter(goes).map((e) => `${names[e.type]} ${e.params.address ?? ''}`.trim()))];
}

function parsed(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/**
 * @param {Object} options
 * @param {string} options.scratch - Folder the fresh profile goes in
 * @param {number} options.trapPort - Port of `openTrap()`: the only proxy Chrome is told of
 * @returns {Promise<Object>} `{engine, pid, page(view), stop()}`; a page has `open(url)`, `run(fn, ...args)`,
 *   `picture()`, `asked` (every address it requested) and `close()`
 */
export async function openChrome({ scratch, trapPort }) {
    const exe = PLACES.find((place) => place && existsSync(place));
    if (!exe) throw new Error('replay lab: no Chrome found (set REPLAY_LAB_CHROME)');
    const profile = mkdtempSync(join(scratch, 'chrome-profile-'));
    const log = join(profile, 'net-log.json');
    mkdirSync(join(profile, 'Default'));
    writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify(PREFERENCES));
    const child = startProcess(exe, [
        '--headless=new',
        `--user-data-dir=${profile}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-domain-reliability',
        '--disable-extensions',
        // Chrome looks for Cast devices on the home network by itself, past any proxy
        // The rest are Chrome's own calls home (time, autofill, search preconnect): the trap stopped them, and should see none
        `--disable-features=${QUIET.join(',')}`,
        '--no-pings',
        '--disable-client-side-phishing-detection',
        '--disable-search-engine-choice-screen',
        '--gaia-url=http://127.0.0.1:9',
        '--google-url=http://127.0.0.1:9',
        '--disable-sync',
        '--disable-quic',
        '--metrics-recording-only',
        '--mute-audio',
        '--hide-scrollbars',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        // Names lead nowhere, and every address but 127.0.0.1, bare numbers included, goes to the trap
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        `--proxy-server=http://127.0.0.1:${trapPort}`,
        // One call has no switch: the install ping (clients1.google.com). It goes around the trap, to a name the rule
        // above resolves to nothing, so it ends inside Chrome
        '--proxy-bypass-list=<-loopback>;127.0.0.1;clients1.google.com',
        `--log-net-log=${log}`,
        'about:blank',
    ]);
    const wire = await connect(await debuggerAddress(profile, child));
    const { product } = await wire.send('Browser.getVersion');

    const page = async (view) => {
        const { targetId } = await wire.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await wire.send('Target.attachToTarget', { targetId, flatten: true });
        const send = (method, params) => wire.send(method, params, { sessionId });
        const asked = [];
        let loaded = () => {};
        wire.on('Page.loadEventFired', (message) => message.sessionId === sessionId && loaded());
        wire.on('Network.requestWillBeSent', ({ params, sessionId: from }) => {
            if (from === sessionId) asked.push(params.request.url);
        });
        await send('Page.enable');
        await send('Network.enable');
        const { width, height, touch } = view;
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch });
        await send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
        const run = async (fn, ...args) => {
            const expression = `(${fn})(...${JSON.stringify(args)})`;
            // As if the player had just pressed: a window the script opens on a press is otherwise blocked
            const given = { expression, awaitPromise: true, returnByValue: true, userGesture: true };
            const reply = await send('Runtime.evaluate', given);
            if (reply.exceptionDetails) {
                const { exception, text } = reply.exceptionDetails;
                throw new Error(`in the page: ${exception?.description ?? text}`);
            }
            return reply.result.value;
        };
        const open = async (url, { sheets = 0 } = {}) => {
            // A tab behind another draws no frames, and the wait below would never end
            await send('Page.bringToFront');
            const done = new Promise((go) => (loaded = go));
            const { errorText } = await send('Page.navigate', { url });
            if (errorText) throw new Error(`replay lab: ${url}: ${errorText}`);
            await done;
            // Fonts load when text first asks for them, and a frame settles what they moved
            await run(async () => {
                await document.fonts.load('14px Roboto');
                await document.fonts.ready;
                await new Promise((go) => requestAnimationFrame(() => requestAnimationFrame(go)));
            });
            if (sheets) assertView(await run(readView), view, sheets);
        };
        const picture = async () =>
            Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
        return { open, run, picture, asked, close: () => wire.send('Target.closeTarget', { targetId }) };
    };

    /** Ends Chrome, reads where its own log says it connected, and removes the profile */
    const stop = async () => {
        await wire.send('Browser.close').catch(() => {});
        await stopProcess(child);
        let reached = null;
        try {
            reached = await readNetLog(log);
            if (process.env.REPLAY_LAB_KEEP_LOG) copyFileSync(log, process.env.REPLAY_LAB_KEEP_LOG);
        } catch {
            // No readable log: `reached` stays null, which is no proof, and the caller says so
        }
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        return { reached };
    };
    return { engine: product, pid: child.pid, page, stop };
}
