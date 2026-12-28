/**
 * The game, as far as the script can tell: a login over a fake socket, the static data, prices, the userscript manager's
 * functions, a fixed clock and an empty database filled from the scene. Runs in the page, before any of the script.
 *
 * Nothing here can reach a network. What the script asks of any address is answered from the scene or refused, and every
 * refusal is counted; the page's own policy and the browser's switches stand behind that.
 *
 * `/scene.js` has put the scene on `window.replayLabScene`. What `serve.mjs` reads and calls is `window.replayLab`.
 */
(() => {
    const { scene, scripts, version } = window.replayLabScene;
    const native = { fetch: window.fetch.bind(window), WebSocket: window.WebSocket, setTimeout: window.setTimeout };
    const pause = (ms) => new Promise((done) => native.setTimeout.call(window, done, ms));

    // ---- What went wrong, and what was asked for ----
    const errors = [];
    /** One panel can log the same line thousands of times; what came first says why */
    const KEPT_ERRORS = 100;
    let errorCount = 0;
    const noteError = (text) => {
        errorCount++;
        if (errors.length < KEPT_ERRORS) errors.push(text);
    };
    const refused = [];
    const answered = [];
    /** Set once: why this scene is not a started script. The first reason stands. */
    let failure = null;
    let doneAt = null;
    let waitingForPrices = false;
    const fail = (kind, reason) => {
        if (!failure && doneAt === null) failure = { kind, reason: String(reason) };
    };
    const words = (value) =>
        value instanceof Error ? `${value.name}: ${value.message}` : typeof value === 'string' ? value : tryJson(value);
    const tryJson = (value) => {
        try {
            return JSON.stringify(value) ?? String(value);
        } catch {
            return String(value);
        }
    };
    const consoleError = console.error;
    console.error = (...parts) => {
        const text = parts.map(words).join(' ').slice(0, 1000);
        noteError(text);
        // The script's own word that a part of it, or all of it, did not come up: it reaches startup:complete all the same
        if (/feature\(s\) failed to initialize|Feature initialization failed|initialization failed:/.test(text)) {
            fail('script', text);
        }
        consoleError.apply(console, parts);
    };
    window.addEventListener('error', (event) => {
        const text = `${words(event.error ?? event.message)} (${event.filename?.split('/').pop()}:${event.lineno})`;
        noteError(text);
        fail('script', text);
    });
    window.addEventListener('unhandledrejection', (event) => {
        noteError(`unhandled: ${words(event.reason)}`);
        fail('script', `unhandled rejection: ${words(event.reason)}`);
    });
    const refuse = (by, address) => refused.push({ by, address: String(address).split(/[?#]/)[0] });
    document.addEventListener('securitypolicyviolation', (event) =>
        refuse(`policy ${event.effectiveDirective}`, event.blockedURI || event.violatedDirective)
    );

    // ---- Clock and chance: the page shows the scene's moment, however long the machine takes ----
    let now = scene.now;
    const RealDate = window.Date;
    RealDate.now = () => now;
    window.Date = new Proxy(RealDate, {
        construct: (target, given, as) => Reflect.construct(target, given.length ? given : [now], as),
        apply: () => new RealDate(now).toString(),
    });
    RealDate.prototype.constructor = window.Date;

    let chance = scene.seed ?? 1;
    const random = () => {
        chance = (chance + 0x6d2b79f5) >>> 0;
        let mixed = Math.imul(chance ^ (chance >>> 15), chance | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
    Math.random = random;
    const getRandomValues = (array) => {
        const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(random() * 256);
        return array;
    };
    const randomUUID = () => {
        const bytes = getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
        return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
    };
    Object.defineProperty(crypto, 'getRandomValues', { value: getRandomValues });
    Object.defineProperty(crypto, 'randomUUID', { value: randomUUID });

    // ---- Requests: the game's two public files, our own server, and nothing else ----
    const GAME_SITE = /^https:\/\/(www|test)\.milkywayidle\.com$/;
    window.fetch = async (input, options) => {
        const url = new URL(input?.url ?? input, location.href);
        const game = GAME_SITE.test(url.origin) ? url.pathname : null;
        if (game === '/game_data/marketplace.json' && scene.prices) {
            answered.push(game);
            return new Response(JSON.stringify(scene.prices), { headers: { 'content-type': 'application/json' } });
        }
        if (game === '/asset-manifest.json') {
            answered.push(game);
            return native.fetch(game);
        }
        if (url.origin === location.origin || /^(blob|data):$/.test(url.protocol)) return native.fetch(input, options);
        refuse('fetch', url);
        throw new TypeError('Failed to fetch');
    };
    const gmRequest = (details = {}) => {
        refuse('GM request', details.url);
        native.setTimeout.call(window, () => details.onerror?.({ error: 'refused by the replay lab', status: 0 }), 0);
        return { abort() {} };
    };
    const openWindow = window.open;
    window.open = (address, ...rest) => {
        const url = new URL(address ?? 'about:blank', location.href);
        if (url.origin === location.origin || /^(blob|about):$/.test(url.protocol)) {
            return openWindow.call(window, address, ...rest);
        }
        refuse('window.open', url);
        return null;
    };

    // ---- The userscript manager ----
    const kept = new Map(Object.entries(scene.gm ?? {}));
    window.unsafeWindow = window;
    window.GM_info = { scriptHandler: 'replay lab', script: { version } };
    window.GM_addStyle = (css) => {
        const style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
        return style;
    };
    window.GM_getValue = (key, fallback) => (kept.has(key) ? structuredClone(kept.get(key)) : fallback);
    window.GM_setValue = (key, value) => void kept.set(key, structuredClone(value));
    window.GM_deleteValue = (key) => void kept.delete(key);
    window.GM_registerMenuCommand = () => 1;
    window.GM_notification = () => {};
    window.GM_xmlhttpRequest = gmRequest;
    window.GM = { xmlHttpRequest: gmRequest };

    // ---- The game's stored static data, read through the game's own helper: a fresh copy each time, as there ----
    const gameData = JSON.stringify(scene.gameData ?? null);
    const marketValues = JSON.stringify(scene.marketValues ?? null);
    window.localStorageUtil = {
        getInitClientData: () => JSON.parse(gameData),
        getMarketItemValues: () => JSON.parse(marketValues),
    };

    // ---- The socket ----
    const GAME_SOCKET = 'wss://api-test.milkywayidle.com/ws';
    const game = { socket: null, heard: [], sent: 0, closes: 0 };
    class StandInSocket extends EventTarget {
        constructor(address) {
            super();
            this.url = String(address);
            this.readyState = 0;
            this.protocol = this.extensions = '';
            this.bufferedAmount = 0;
            this.binaryType = 'blob';
            for (const type of ['open', 'message', 'close', 'error']) {
                this.addEventListener(type, (event) => this[`on${type}`]?.(event));
            }
            const ours = this.url.startsWith(GAME_SOCKET);
            if (!ours) refuse('WebSocket', this.url);
            native.setTimeout.call(window, () => {
                if (!ours) return this.#end(1006, false);
                this.readyState = 1;
                this.dispatchEvent(new Event('open'));
            });
        }
        #end(code, wasClean) {
            this.readyState = 3;
            if (!wasClean) this.dispatchEvent(new Event('error'));
            this.dispatchEvent(new CloseEvent('close', { code, wasClean }));
        }
        /** The script never sends on the game's socket; were it to, the count says so */
        send() {
            game.sent++;
        }
        close(code = 1005) {
            if (this.readyState > 1) return;
            game.closes++;
            this.readyState = 2;
            native.setTimeout.call(window, () => this.#end(code, true));
        }
    }
    // Behind a Proxy it reads as native code, so the script wraps it the way it wraps the browser's own
    // (`wrapWebSocketConstructor` in src/core/websocket.js) and is listening before the first message
    window.WebSocket = new Proxy(StandInSocket, {});
    for (const [name, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
        StandInSocket[name] = StandInSocket.prototype[name] = value;
    }

    const send = (message) => {
        if (game.socket?.readyState !== 1) throw new Error('replay lab: the stand-in game has no open socket');
        game.socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    };
    /** The game's side: connects once the script is in place, and reads every message, as the client does */
    const openGame = () => {
        game.socket = new window.WebSocket(`${GAME_SOCKET}?hash=made-up`);
        game.socket.addEventListener('message', (event) => game.heard.push(JSON.parse(event.data).type));
        game.socket.addEventListener('open', () => send({ type: 'init_character_data', ...scene.login }));
    };

    // ---- Storage ----
    const DATABASE = 'ToolashaDB';
    const settled = (request) =>
        new Promise((done, broken) => {
            request.onsuccess = () => done(request.result);
            request.onerror = () => broken(request.error);
        });
    /** Stores the script itself looks for while it opens the database */
    const knownStores = new Set();
    const contains = DOMStringList.prototype.contains;
    DOMStringList.prototype.contains = function (name) {
        knownStores.add(name);
        return contains.call(this, name);
    };
    /**
     * The scene's records, before the script runs. Version 1 with the seeded stores only: the script then upgrades it as
     * it would any old database and makes the rest, so its list of stores is never copied here.
     */
    const seedRecords = async () => {
        const found = (await indexedDB.databases()).map(({ name }) => name);
        if (found.length || localStorage.length) throw new Error(`storage is not empty: ${found.join(', ')}`);
        const records = Object.entries(scene.records ?? {});
        if (!records.length) return;
        const request = indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => records.forEach(([store]) => request.result.createObjectStore(store));
        const database = await settled(request);
        for (const [store, values] of records) {
            const table = database.transaction(store, 'readwrite').objectStore(store);
            await Promise.all(Object.entries(values).map(([key, value]) => settled(table.put(value, key))));
        }
        database.close();
    };
    const sameSetting = (id, asked) => {
        const { isTrue, value } = window.Toolasha.Core.config.settingsMap[id] ?? {};
        return isTrue === asked || value === asked;
    };
    /** What a player who has used this build before has stored: every setting, and that its news were seen */
    const seedAnswers = async () => {
        const { config, storage, getAllSettingIds } = window.Toolasha.Core;
        if (!storage.available) throw new Error('storage did not open');
        const own = scene.records?.settings ?? {};
        const { id } = scene.login.character;
        const put = async (key, value) => {
            if (!(key in own)) await storage.setJSON(key, value, 'settings', true);
        };
        const map = {};
        for (const [setting, entry] of Object.entries(config.settingsMap)) {
            const kind = Object.hasOwn(entry, 'isTrue') ? 'isTrue' : 'value';
            map[setting] = { id: setting, [kind]: scene.settings?.[setting] ?? entry[kind] };
        }
        const unknown = Object.keys(scene.settings ?? {}).filter((setting) => !map[setting]);
        if (unknown.length) throw new Error(`this build has no setting ${unknown.join(', ')}`);
        await put(`script_settingsMap_${id}`, map);
        const { version: running, fork } = window.Toolasha;
        const seen = { fork, version: running, knownIds: getAllSettingIds(), seenAt: now };
        // `<id>#N` is the Nth time the script offers a setting again: more rounds than any has
        const rounds = ['', '#2', '#3', '#4', '#5', '#6', '#7', '#8', '#9'];
        const offeredIds = seen.knownIds.flatMap((setting) => rounds.map((round) => setting + round));
        await put(`whatsNew_state_${id}`, { ...seen, offeredIds, unshownIds: [], unshownOff: [] });
        // Shown once to each player: a backup offer to one with history, and a notice eight seconds in
        await put('toolasha_forkBackupPrompted', true);
        await put('updateCheckIntroduced', true);
    };

    // ---- Start ----
    const marks = () => window.Toolasha?.Core?.performanceMonitor?.marks ?? [];
    const reached = (name) => marks().some((mark) => mark.name === name);
    const until = async (test) => {
        while (!test()) await pause(10);
    };
    const loadScript = (src) =>
        new Promise((done, broken) => {
            const script = document.createElement('script');
            script.src = src;
            script.onload = done;
            script.onerror = () => broken(new Error(`${src} did not load`));
            document.head.appendChild(script);
        });
    const question = () => {
        const dialog = document.querySelector('[data-toolasha-surface="dialog"] > div');
        return dialog ? (dialog.firstElementChild?.textContent ?? 'untitled') : null;
    };
    /** startup:complete is marked even after a start on defaults, so what the scene gave has to be there as well */
    const shortOf = () => {
        const { dataManager, config, storage, performanceMonitor } = window.Toolasha.Core;
        const wrong = [];
        const current = dataManager.getCurrentCharacterId();
        if (String(current) !== String(scene.login.character.id)) wrong.push(`the character is ${current}`);
        if (!storage.available) wrong.push('storage is not open');
        if (!config.characterSettingsLoaded) wrong.push('the saved settings were not read');
        const data = dataManager.getInitClientData();
        if (Object.keys(data?.itemDetailMap ?? {}).length !== Object.keys(scene.gameData.itemDetailMap).length) {
            wrong.push('the game data was not read');
        }
        for (const [id, asked] of Object.entries(scene.settings ?? {})) {
            if (!sameSetting(id, asked)) wrong.push(`setting ${id} is not ${asked}`);
        }
        for (const store of Object.keys(scene.records ?? {})) {
            if (!knownStores.has(store)) wrong.push(`the script has no store ${store}`);
        }
        const failed = performanceMonitor.marks.find((mark) => mark.name === 'features:done')?.detail?.failed;
        if (failed !== 0) wrong.push(`${failed} features failed`);
        if (game.sent || game.closes) wrong.push('the script used the game socket');
        return wrong;
    };
    const start = async () => {
        // One asked after the start is for settle() to find: here it would depend on which of the two came first
        const watch = setInterval(() => {
            if (question() && !reached('startup:complete')) fail('question', `asked "${question()}" before it started`);
        }, 20);
        try {
            await seedRecords();
            for (const src of scripts) {
                await loadScript(src);
                // Charts move by the clock, which stands still: a chart would stay at the first frame, with no line in it
                if (window.Chart?.defaults) window.Chart.defaults.animation = false;
            }
            await until(() => failure || reached('config:loaded'));
            if (failure) return;
            if (!scene.firstRun) await seedAnswers();
            openGame();
            await until(() => failure || reached('startup:complete'));
            // Prices are fetched beside the start, not ahead of it
            if (scene.prices) {
                waitingForPrices = true;
                await until(() => failure || window.Toolasha.Core.marketAPI.marketData);
                waitingForPrices = false;
            }
            const wrong = failure ? [] : shortOf();
            if (wrong.length) fail('script', `reached startup:complete, but ${wrong.join('; ')}`);
            if (!failure) doneAt = performance.now();
        } catch (error) {
            fail('script', error.message);
        } finally {
            clearInterval(watch);
        }
    };

    /**
     * Features that started without an error and drew nothing, and anchors this page lacks: the script's own checks.
     * It shows them in a notice only, over whatever the scene is there to show.
     */
    const undrawn = () => {
        const { Core, debug } = window.Toolasha;
        const found = [...Core.featureRegistry.checkFeatureHealth(), ...debug.canary(), ...debug.schema()];
        return found.filter(({ key }) => !scene.undrawn?.includes(key)).map(({ name, reason }) => `${name}: ${reason}`);
    };

    /** Timers that speak up after the start (health check, missing anchors, gear check) are through by then */
    const LAST_CHECKS = 2500;
    window.replayLab = {
        native,
        start,
        send,
        setClock: (time) => void (now = time),
        settle: async () => {
            await pause(Math.max(0, doneAt + LAST_CHECKS - performance.now()));
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
            return undrawn();
        },
        status: () => ({
            done: doneAt !== null,
            failure,
            question: question(),
            waitingForPrices,
            errors,
            errorCount,
            refused,
            answered,
            game: { heard: game.heard, sent: game.sent, closes: game.closes },
            marks: marks().map(({ name, at }) => ({ name, at: Math.round(at) })),
            toasts: [...document.querySelectorAll('#toolasha-toasts > *')].map((toast) => toast.textContent),
        }),
    };
})();
