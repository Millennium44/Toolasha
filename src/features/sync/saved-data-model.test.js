/**
 * Saved histories against a simple model: two tabs and two to four devices, driven in random orders.
 *
 * Every tab is its own copy of the real storage, history and sync modules over a fake IndexedDB (one per device),
 * and the devices share a fake gist. A seeded generator adds, advances, deletes and clears rows, switches
 * character, reloads and crashes tabs, fails reads and writes, holds the database, sets the devices' clocks apart,
 * pushes and pulls. When all is quiet every device must show what the model says: a row nobody deleted is there at
 * its furthest copy, a deleted one is gone.
 *
 * Worst failure: a saved row lost, or a deleted one back. A failing case prints its seed and shortest sequence.
 */
/* global process */
import { describe, test, expect, vi, beforeAll, afterAll } from 'vitest';
import { createFakeBrowser } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/settings-storage.js', () => ({ default: { reconcileKeyMigrationState: async () => {} } }));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../utils/yield-to-browser.js', () => ({ yieldToBrowser: async () => {} }));
vi.mock('../../utils/toast.js', () => ({ showToast: () => null }));
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => null }));
vi.mock('./pull-summary-panel.js', () => ({ openPullSummaryPanel: () => {} }));
vi.mock('./sync-compress.js', () => ({
    compressionAvailable: () => false,
    gzipText: async (text) => text,
    gunzipToText: async (text) => text,
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => null,
    requestAdoptionConsent: () => Promise.resolve(null),
}));

/**
 * The build a device runs: this one, or for a run by hand an older checkout's `src` (SAVED_DATA_OLD_BUILD, on device
 * B), so two builds share one gist. The older tree needs the same stand-ins, which `beforeAll` gives it.
 */
const OLD_BUILD = process.env.SAVED_DATA_OLD_BUILD;
const load = (tab, path) =>
    tab.device.old ? import(/* @vite-ignore */ `${OLD_BUILD}/${path}`) : import(/* @vite-ignore */ `../../${path}`);

/** The gist the devices share, with `writeSyncGist`'s contract as `sync-merge-push.test.js` states it */
const gist = vi.hoisted(() => ({ state: null, etag: 0, revisions: [] }));
vi.mock('./gist-client.js', () => {
    class GistError extends Error {
        constructor(kind, message) {
            super(message);
            this.kind = kind;
        }
    }
    const files = () => ({ 'toolasha-sync.json': 100, 'toolasha-data-000.json': gist.state.payload.length });
    const versionOf = (etag) => `v${etag}`;
    const history = () => gist.revisions.map((revision) => revision.version).reverse();
    return {
        GistError,
        clearRawFileCache: () => {},
        chunkPayload: (text) => [text],
        findSyncGist: async () => (gist.state ? 'g1' : null),
        inspectSyncGist: async (_token, id) => ({ id, isSyncGist: Boolean(gist.state), server: null }),
        readGistHead: async () => (gist.state ? versionOf(gist.etag) : null),
        readSyncGist: async (_token, _id, { etag } = {}) => {
            if (!gist.state) throw new GistError('not-found', 'no gist');
            const current = `W/"${gist.etag}"`;
            if (etag && etag === current) return { notModified: true, etag };
            return {
                manifest: gist.state.manifest,
                payload: gist.state.payload,
                etag: current,
                files: files(),
                history: history(),
                version: versionOf(gist.etag),
            };
        },
        readSyncGistRevision: async (_token, _id, version) => {
            const revision = gist.revisions.find((entry) => entry.version === version);
            if (!revision) throw new GistError('not-found', 'no such revision');
            return { manifest: revision.manifest, payload: revision.payload, history: history(), version };
        },
        writeSyncGist: async (_token, id, manifest, chunks, _prev, known, options = {}) => {
            const { unattended = false, isAhead = null } = options;
            let listing = null;
            if (gist.state) {
                const current = `W/"${gist.etag}"`;
                const same =
                    (unattended && known?.fromWrite === true && known.version === versionOf(gist.etag)) ||
                    known?.etag === current;
                listing = same
                    ? { syncSeq: known.syncSeq, exportedAt: null, version: known.version, fresh: false }
                    : {
                          syncSeq: gist.state.manifest.syncSeq ?? null,
                          exportedAt: gist.state.manifest.exportedAt,
                          version: versionOf(gist.etag),
                          fresh: true,
                      };
            }
            if (isAhead && listing?.fresh && isAhead(listing)) throw new GistError('behind', 'ahead');
            const syncSeq =
                listing?.syncSeq != null && listing.syncSeq >= manifest.syncSeq
                    ? listing.syncSeq + 1
                    : manifest.syncSeq;
            const basedOn = gist.state && listing?.version ? listing.version : null;
            gist.etag += 1;
            gist.state = {
                manifest: JSON.parse(JSON.stringify({ ...manifest, syncSeq, ...(basedOn ? { basedOn } : {}) })),
                payload: chunks.join(''),
            };
            gist.revisions.push({ version: versionOf(gist.etag), ...gist.state });
            const after = history();
            const base = basedOn ? after.indexOf(basedOn) : -1;
            const between = basedOn && base > 1 ? after.slice(1, base) : [];
            return {
                id: id ?? 'g1',
                updatedAt: 'now',
                etag: `W/"write-${gist.etag}"`,
                files: files(),
                syncSeq,
                version: versionOf(gist.etag),
                versionFromWrite: true,
                manifest: gist.state.manifest,
                basedOn,
                intervening: between.slice(0, 5).reverse(),
                interveningTruncated: between.length > 5,
            };
        },
    };
});

const STORES = ['settings', 'alchemyHistory', 'lootLogHistory', 'marketListings', 'unifiedRuns'];
const HOUR = 3_600_000;
const START = Date.UTC(2026, 6, 10, 9);
const CHARS = ['c1', 'c2'];

/** mulberry32 */
function randomOf(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Let `promise` settle, moving the clock only as far as it needs */
async function finish(promise, limitMs = 120_000) {
    let done = false;
    let failure;
    let value;
    Promise.resolve(promise).then(
        (result) => {
            value = result;
            done = true;
        },
        (error) => {
            failure = error;
            done = true;
        }
    );
    for (let turn = 0; turn < 60 && !done; turn += 1) await Promise.resolve();
    for (let spent = 0; !done && spent < limitMs; spent += 50) await vi.advanceTimersByTimeAsync(50);
    if (failure) throw failure;
    if (!done) throw new Error('never settled');
    return value;
}

/**
 * How each history is used, through the calls its feature makes. `list` is what the tab shows; `rows` are
 * `{id, rev}` for the model.
 */
const runsIn = (session) => [session, ...mergedRuns(session).flatMap(runsIn)];
const ownRun = (session) =>
    mergedRuns(session).reduce((left, part) => left - part.totalAttempts, session.totalAttempts);
/** The runs merged as a build up to 3.105.0 did it, which kept no record of them, as they were then */
const oldRuns = new Map();
function mergedRuns(session) {
    const parts = session.mergedParts || [];
    const names = (part) => [part.id, ...(part.mergedFrom || []), ...(part.mergedParts || []).flatMap(names)];
    const recorded = new Set(parts.flatMap(names));
    const named = (session.mergedFrom || []).filter((id) => !recorded.has(id));
    return [...parts, ...named.map((id) => oldRuns.get(id))];
}

const HISTORIES = {
    alchemy: {
        perCharacter: true,
        open: async () => {
            const { createAlchemySessionStore } = await import('../alchemy/alchemy-session-store.js');
            return createAlchemySessionStore('transmuteSessions', 'Alchemy');
        },
        make: (id, at) => ({ id, startTime: at, totalAttempts: 1, itemHrid: '/items/x' }),
        rowOf: (row) => ({ id: row.id, rev: row.totalAttempts }),
        list: (store, tab) => store.load(tab.char),
        put: async (store, tab, row) => {
            const sessions = await store.load(tab.char);
            const index = sessions.findIndex((entry) => entry.id === row.id);
            if (index === -1) sessions.push(row);
            else sessions[index] = row;
            return store.save(tab.char, sessions);
        },
        advance: (row) => ({ ...row, totalAttempts: row.totalAttempts + 1 }),
        remove: async (store, tab, row) => {
            const char = tab.char;
            const current = await store.load(char);
            const deleted = current.filter((entry) => entry.id === row.id);
            if (deleted.length === 0) return false;
            return store.save(
                char,
                current.filter((entry) => entry.id !== row.id),
                { deleted }
            );
        },
        clear: (store, tab) => store.clear(tab.char),
        leave: (store) => store.forget(),
    },
    loot: {
        perCharacter: true,
        open: async () => (await import('../actions/loot-log-history.js')).default,
        make: (id, at) => ({
            characterActionId: Number(id.replace(/\D/g, '')),
            actionHrid: `/actions/${id}`,
            startTime: new Date(at).toISOString(),
            endTime: new Date(at + 1000).toISOString(),
            actionCount: 1,
            drops: {},
        }),
        rowOf: (row) => ({ id: row.actionHrid.split('/').pop(), rev: row.actionCount }),
        list: (store) => store.getHistoricalEntries(new Set()),
        put: async (store, tab, row) => {
            await store.mergeAndSave([row]);
            return !store._store.wasUnreadable(tab.char);
        },
        advance: (row) => ({
            ...row,
            actionCount: row.actionCount + 1,
            endTime: new Date(Date.parse(row.endTime) + 1000).toISOString(),
        }),
        remove: (store, _tab, row) => store.deleteEntry(row),
        clear: (store) => store.clearHistory(),
    },
    archive: {
        perCharacter: true,
        serverTimed: true,
        open: async () => (await import('../market/listing-archive.js')).default,
        make: (id, at) => ({
            id: Number(id.replace(/\D/g, '')),
            timestamp: at,
            createdTimestamp: new Date(at).toISOString(),
            itemHrid: '/items/x',
            status: 'active',
            filledQuantity: 1,
        }),
        rowOf: (row) => ({ id: `r${row.id}`, rev: row.filledQuantity }),
        list: async (store, tab) => (await store.read(tab.char)) || [],
        put: async (store, tab, row) => (await store.add(tab.char, [row])).ok,
        advance: (row) => ({ ...row, filledQuantity: row.filledQuantity + 1 }),
        remove: (store, tab, row) => store.remove(tab.char, [row.id]),
        clear: (store, tab) => store.clear(tab.char),
    },
    dungeon: {
        perCharacter: false,
        serverTimed: true,
        open: async () => (await import('../combat/dungeon-tracker-storage.js')).default,
        make: (id, at) => ({
            timestamp: new Date(at).toISOString(),
            dungeonName: id,
            dungeonHrid: `/actions/combat/${id}`,
            tier: 0,
            duration: 60_000 + Number(id.replace(/\D/g, '')),
            source: 'tracker',
        }),
        rowOf: (row) => ({ id: row.dungeonName, rev: 1 }),
        list: async (store) => (await store.getAllRunsOrNull({ includeAttempts: true })) || [],
        put: (store, _tab, row) => store.saveTeamRun(`team${row.dungeonName}`, row),
        advance: null,
        remove: (store, _tab, row) => store.deleteRun(store.tabRunIdentity(row)),
        clear: (store) => store.clearAllRuns(),
    },
    enhancement: {
        perCharacter: true,
        // A copy that went on after the deletion holds attempts nobody deleted
        outlives: true,
        open: async (tab) => ({
            api: await load(tab, 'features/enhancement/enhancement-storage.js'),
            // Loaded with the tab: a later import would be the copy of whichever tab opened last
            backup: await load(tab, 'utils/full-backup.js'),
            sessions: await load(tab, 'features/enhancement/enhancement-session.js'),
            live: null,
        }),
        make: (id, at) => ({ id, itemHrid: '/items/x', startTime: at, lastUpdateTime: at, totalAttempts: 1 }),
        rowOf: (row) => ({ id: row.id, rev: ownRun(row) }),
        // Every run a session holds: its own, and those merged into it
        holds: (row) =>
            runsIn(row).map((run) => ({ id: run.id, rev: ownRun(run), finished: run.state === 'completed' })),
        list: async (store) => {
            store.live = await store.api.loadSessions();
            return Object.values(store.live);
        },
        put: async (store, _tab, row) => {
            store.live = await store.api.loadSessions();
            const readable = store.api.sessionsLoaded();
            store.live[row.id] = row;
            await store.api.saveSessions(store.live);
            await store.api.saveCurrentSessionId(row.id);
            return readable;
        },
        // A finished one goes on as the tracker resumes it
        advance: (row, at) => ({
            ...row,
            ...(row.state === 'completed'
                ? {
                      state: 'tracking',
                      endTime: null,
                      pastActiveSpans: [...(row.pastActiveSpans || []), { start: row.startTime, end: row.endTime }],
                  }
                : {}),
            totalAttempts: row.totalAttempts + 1,
            lastUpdateTime: at,
        }),
        // Closed at its last attempt: nothing but the state says so
        finish: async (store, _tab, row) => {
            store.live = await store.api.loadSessions();
            Object.assign(store.live[row.id], { state: 'completed', endTime: row.lastUpdateTime });
            await store.api.saveSessions(store.live);
            if ((await store.api.loadCurrentSessionId()) === row.id) await store.api.saveCurrentSessionId(null);
        },

        remove: async (store, _tab, row) => {
            store.live = await store.api.loadSessions();
            await store.api.deleteSession(store.live, row.id);
            // As the tracker does
            if ((await store.api.loadCurrentSessionId()) === row.id) await store.api.saveCurrentSessionId(null);
        },
        clear: async (store) => {
            store.live = await store.api.loadSessions();
            for (const id of Object.keys(store.live)) delete store.live[id];
            await store.api.saveSessions(store.live);
            await store.api.saveCurrentSessionId(null);
        },
        leave: (store) => store.api.resetPendingSessionCache(),
        resave: async (store) => store.api.saveSessions(await store.api.loadSessions()),
        // As the tracker does: the later one takes the other in
        merge: async (store, _tab, rows) => {
            const [from, into] = rows.map((row) => store.live[row.id]);
            store.sessions.foldSessions([from, into]);
            delete store.live[from.id];
            if ((await store.api.loadCurrentSessionId()) === from.id) await store.api.saveCurrentSessionId(into.id);
            await store.api.saveSessions(store.live);
        },
        // The same by a build that kept no record: once per run, or what each held of it could not be told
        // It leaves on the disk the sum, the names, and one plain time for the one session it took off the list
        mergeOld: async (store, tab, rows) => {
            const [sessions, graves] = ['sessions', 'sessionTombstones'].map(
                (name) => `enhancementTracker_${name}_${tab.char}`
            );
            const stored = await tab.storage.get(sessions, 'settings', {});
            const [from, into] = rows.map((row) => stored[row.id]);
            if (!from || !into) return false;
            for (const run of runsIn(from)) {
                oldRuns.set(run.id, { id: run.id, state: 'completed', totalAttempts: ownRun(run) });
            }
            const before = into.mergedParts;
            store.sessions.foldSessions([from, into]);
            if (before) into.mergedParts = before;
            else delete into.mergedParts;
            delete stored[from.id];
            await tab.storage.setJSON(sessions, stored, 'settings', true);
            const marks = await tab.storage.get(graves, 'settings', {});
            await tab.storage.setJSON(graves, { ...marks, [from.id]: Date.now() }, 'settings', true);
            return true;
        },
        // A backup from before the deletion: the sessions stored now, and the deleted one
        restore: async (store, tab, row) => {
            const key = `enhancementTracker_sessions_${tab.char}`;
            const stored = await tab.storage.get(key, 'settings', {});
            const sessions = { ...stored, [row.id]: stored[row.id] ?? row };
            await store.backup.importEverything({ formatVersion: 1, stores: { settings: { [key]: sessions } } });
            return Object.values(sessions);
        },
        // The session named as running must be one the tab shows
        check: async (store) => {
            const running = await store.api.loadCurrentSessionId();
            return running === null || Object.hasOwn(store.live, running) ? null : `running ${running} is not there`;
        },
    },
};

/** Ledger fills: recorded from listing events, never deleted by hand */
HISTORIES.ledger = {
    perCharacter: true,
    serverTimed: true,
    open: async () => {
        const store = (await import('../market/trade-ledger-store.js')).default;
        await store.initialize();
        return store;
    },
    ready: (store, tab) => store.isLoaded && store._loadedFor === tab.char,
    make: (id, at) => ({
        id: Number(id.replace(/\D/g, '')),
        characterID: null,
        createdTimestamp: new Date(at).toISOString(),
        itemHrid: '/items/x',
        enhancementLevel: 0,
        isSell: true,
        price: 100,
        orderQuantity: 1,
        filledQuantity: 0,
        status: '/market_listing_status/active',
    }),
    rowOf: (row) => ({ id: `r${row.listingId}`, rev: 1 }),
    list: async (store) => store.getRecords(),
    put: async (store, tab, row) => {
        const open = { ...row, characterID: tab.char };
        store.handleMarketUpdate({ endMarketListings: [open], myMarketListings: [open] });
        store.handleMarketUpdate({
            endMarketListings: [{ ...open, filledQuantity: 1, status: '/market_listing_status/filled' }],
            myMarketListings: [],
        });
    },
    advance: null,
    remove: null,
    clear: null,
};

const PARTY = 'tab2:ch:/chat_channel_types/party';
/** Chat lines: this device's only, so tabs and characters but never sync */
HISTORIES.chat = {
    perCharacter: true,
    open: async (tab) => {
        const store = (await import('../chat/chat-history-persistence.js')).default;
        store.enable(() => 500);
        store.openFor = tab.char;
        tab.storage.onBeforeTeardown(() => {
            store.flushPending({ leaving: true })?.catch?.(() => {});
        });
        await store.load();
        return store;
    },
    make: (id, at) =>
        `<div class="ChatMessage_chatMessage__x" data-mwi-msg-id="${id}"><span>[${new Date(at).toLocaleString('en-US')}] </span>` +
        `<span class="ChatMessage_name__1"><div class="CharacterName_name__1"><span>Someone</span></div></span><span>: ${id}</span></div>`,
    rowOf: (row) => ({ id: /data-mwi-msg-id="([^"]+)"/.exec(row)[1], rev: 1 }),
    list: async (store, tab) => {
        if (store.openFor !== tab.char) {
            store.enable(() => 500);
            store.openFor = tab.char;
            await store.load();
        }
        return store.messagesFor(PARTY) || [];
    },
    put: async (store, tab, row) => {
        await HISTORIES.chat.list(store, tab);
        store.record(PARTY, row);
    },
    leave: (store) => {
        store.flushForTeardown();
        store.reset();
        store.openFor = null;
    },
    advance: null,
    remove: null,
    clear: null,
};

class Tab {
    constructor(device, char) {
        this.device = device;
        this.char = char;
        this.listeners = {};
        /** Model changes this tab made that have not been seen to land */
        this.unlanded = [];
        /** Those among them that say a session was finished */
        this.finishing = [];
        this.running = new Set();
    }

    async open(kinds) {
        vi.resetModules();
        const tab = this;
        const root = this.device.old ? OLD_BUILD : '../..';
        vi.doMock(`${root}/core/config.js`, () => ({
            default: {
                getSetting: (key, fallback) => tab.device.settings[key] ?? fallback,
                getKnownCharacters: async () => CHARS.map((id) => ({ id, name: id })),
                onSettingChange: () => {},
                offSettingChange: () => {},
                onSettingsLoaded: () => () => {},
            },
        }));
        vi.doMock(`${root}/core/data-manager.js`, () => ({
            default: {
                characterData: {},
                getCurrentCharacterId: () => tab.char,
                getCurrentCharacterName: () => tab.char,
                getCurrentCharacterGameMode: () => 'standard',
                getMarketListings: () => [],
                on: (event, handler) => (tab.listeners[event] ||= []).push(handler),
                off: () => {},
            },
        }));
        this.storage = (await load(this, 'core/storage.js')).default;
        const { db, holds } = this.device.browser.connect();
        this.holds = holds;
        this.storage.db = db;
        this.storage.available = true;
        this.storage.ready = Promise.resolve(true);
        this.storage._reconnect = async () => {
            this.storage.db = db;
            return true;
        };
        this.storage._createWriteChannel = () => this.device.channel(this);
        this.histories = {};
        for (const kind of kinds) this.histories[kind] = await HISTORIES[kind].open(this);
        if (this.histories.dungeon) {
            const { runIdentity } = await import('../combat/dungeon-tracker-storage.js');
            this.histories.dungeon.tabRunIdentity = runIdentity;
        }
        if (this.device.world.sync) this.sync = (await load(this, 'features/sync/sync-manager.js')).default;
        // What the game's own messages teach a page about its clock
        const clock = await load(this, 'core/server-clock.js');
        clock.learnServerClock(Date.now() - this.device.clock);
        return this;
    }

    emit(event) {
        for (const handler of this.listeners[event] || []) handler({});
    }

    /** The page closes: what the entrypoint's `beforeunload` and `pagehide` do, or nothing at all for a crash */
    async close({ crash = false } = {}) {
        if (!crash) {
            this.storage.flushAll().catch(() => {});
            await this.storage.closeForTeardown('pagehide');
        }
        this.device.channels.delete(this);
        this.storage.db = null;
        this.storage._awaitConnection = async () => false;
        this.storage.cleanupPendingWrites?.();
        this.closed = true;
    }
}

class Device {
    constructor(world, name, clock) {
        this.world = world;
        this.name = name;
        this.clock = clock;
        this.browser = createFakeBrowser(STORES);
        this.settings = {
            sync_enabled: true,
            sync_token: 'ghp_x',
            sync_scope: 'everything',
            market_tradeLedger: true,
        };
        this.channels = new Map();
    }

    /** Commit announcements between this browser's tabs */
    channel(tab) {
        const channel = {
            onmessage: null,
            postMessage: (data) => {
                for (const [other, theirs] of this.channels) {
                    if (other !== tab) queueMicrotask(() => theirs.onmessage?.({ data: structuredClone(data) }));
                }
            },
            close: () => this.channels.delete(tab),
        };
        this.channels.set(tab, channel);
        return channel;
    }
}

/** One run of a list of operations */
class World {
    constructor({ kinds, sync, skew, tabsPerDevice, devices = 2, lastFirst = false, jumps = 0, idle = false }) {
        gist.state = null;
        gist.etag = 0;
        gist.revisions = [];
        oldRuns.clear();
        this.kinds = kinds;
        this.sync = sync;
        this.lastFirst = lastFirst;
        this.jumps = jumps;
        this.idle = idle;
        this.now = START;
        this.devices = [new Device(this, 'A', 0)];
        if (sync) this.devices.push(new Device(this, 'B', skew));
        if (sync && devices > 2) this.devices.push(new Device(this, 'C', -skew / 2));
        if (sync && devices > 3) this.devices.push(new Device(this, 'D', skew / 3));
        if (sync && OLD_BUILD) this.devices[1].old = true;
        this.tabsPerDevice = tabsPerDevice;
        this.tabs = [];
        /** `${kind}|${char}|${id}` -> what the model knows */
        this.model = new Map();
        this.log = [];
        /** character -> the tab playing it */
        this.playing = new Map();
    }

    async start() {
        for (const device of this.devices) {
            for (let index = 0; index < this.tabsPerDevice; index += 1) {
                this.act(device);
                this.tabs.push(await new Tab(device, 'c1').open(this.kinds));
            }
        }
    }

    /** Sit at a device: the one clock moves on by whatever the last one spent, and shows this device's time */
    act(device) {
        if (this.acting) this.now = Math.max(this.now, Date.now() - this.acting.clock);
        this.acting = device;
        vi.setSystemTime(this.now + device.clock);
    }

    pass(ms) {
        this.now += ms;
    }

    /** Time goes by for every page: long enough for what is waiting to be written, then a jump over the rest */
    async elapse(ms) {
        const lived = Math.min(ms, 12_000);
        await vi.advanceTimersByTimeAsync(lived);
        this.act(this.acting);
        this.pass(ms - lived);
    }

    key(kind, tab, id) {
        return `${kind}|${HISTORIES[kind].perCharacter ? tab.char : '*'}|${id}`;
    }

    /** Note a change on the model, undone to "either way" if the tab dies before it lands */
    note(tab, entry, change) {
        Object.assign(entry, change);
        tab.unlanded.push(entry);
    }

    async run(op) {
        const tab = this.tabs[op.tab % this.tabs.length];
        const { device } = tab;
        await this.elapse(op.ms ?? 1000);
        this.act(device);
        const refusing = tab.holds.refuse || tab.holds.refuseReads;
        const label = await this.step(op, tab);
        // Asked for while the database refuses: it may never land, and the feature says so or tries again later
        if (refusing && ['add', 'advance', 'delete', 'clear'].includes(op.t)) {
            for (const entry of tab.unlanded) {
                if (entry.state !== 'live' || entry.rev === 1) entry.state = 'either';
                entry.revSoft = true;
            }
        }
        const at = new Date(this.now).toISOString().slice(11, 23);
        this.log.push(
            `${at} ${device.name}${op.tab % this.tabs.length} ${op.t} ${label ?? '(nothing to do)'} wait ${op.wait ?? 0}`
        );
        if (op.wait) await vi.advanceTimersByTimeAsync(op.wait);
        for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
    }

    /**
     * The game lets one tab play a character: a tab that takes over from another (or another device) does so by
     * loading the page
     */
    async takeOver(tab) {
        if (this.playing.get(tab.char) === tab) return tab;
        const index = this.tabs.indexOf(tab);
        if (this.playing.has(tab.char)) await this.reload(tab, false);
        const now = this.tabs[index];
        this.playing.set(now.char, now);
        return now;
    }

    async step(op, given) {
        const { device } = given;
        const tab = op.t === 'add' || op.t === 'advance' ? await this.takeOver(given) : given;
        const kind = this.kinds[op.kind % this.kinds.length];
        const history = HISTORIES[kind];
        if ((op.t === 'delete' && !history?.remove) || (op.t === 'clear' && !history.clear)) return null;
        for (let turn = 0; history.ready && !history.ready(tab.histories[kind], tab) && turn < 20; turn += 1) {
            await vi.advanceTimersByTimeAsync(5);
        }
        const store = tab.histories[kind];
        switch (op.t) {
            case 'add': {
                const id = `r${op.id}`;
                // A listing or a dungeon run carries the server's time; the rest this device's
                const row = history.make(id, history.serverTimed ? this.now : Date.now());
                const entry = { rev: 1, state: 'live' };
                if (this.model.has(this.key(kind, tab, id))) return null;
                this.model.set(this.key(kind, tab, id), entry);
                this.note(tab, entry, {});
                const saved = await finish(history.put(store, tab, row));
                if (saved === false) entry.state = 'either';
                return `${kind} ${tab.char} ${id}`;
            }
            case 'advance':
            case 'delete': {
                const shown = await finish(history.list(store, tab));
                if (shown.length === 0) return null;
                const row = shown[op.pick % shown.length];
                const { id, rev } = history.rowOf(row);
                const entry = this.model.get(this.key(kind, tab, id));
                if (!entry) throw new Error(`the tab shows a row nobody made: ${kind} ${id}`);
                if (op.t === 'advance') {
                    if (!history.advance) return null;
                    const next = history.advance(row, Date.now());
                    const to = rev + 1;
                    if (entry.state === 'gone' && to > entry.goneRev)
                        entry.state = history.outlives ? 'live' : 'either';
                    // Built on a copy that was not the furthest: which of the two is kept is the history's own rule
                    if (to <= entry.rev) entry.revSoft = true;
                    if (to > entry.rev) this.note(tab, entry, { rev: to, soft: entry.soft });
                    const saved = await finish(history.put(store, tab, next));
                    if (saved === false) entry.revSoft = true;
                    return `${kind} ${tab.char} ${id} to ${to}`;
                }
                // Another copy that went further than the one deleted outlives the deletion
                const outlived = entry.rev > rev;
                if (entry.state === 'live' && !outlived) this.note(tab, entry, { state: 'gone', goneRev: rev });
                else if (outlived && !(history.outlives && entry.state === 'live')) entry.state = 'either';
                if (entry.state === 'gone') entry.row = row;
                if (this.closeCall({ restored: entry.restored }, device)) entry.state = 'either';
                entry.deleted = { at: this.now, device };
                // Merged on one device, deleted as a session of its own on another: either may be the later
                if (entry.merges) entry.state = 'either';
                const alone = new Set(shown.map((other) => history.rowOf(other).id));
                for (const run of history.holds?.(row).slice(1) ?? []) {
                    const inside = this.model.get(this.key(kind, tab, run.id));
                    if (alone.has(run.id)) continue;
                    // Deleted with the session it is in, unless another copy of it is elsewhere
                    if (inside.merges > 1 || inside.state === 'either') inside.state = 'either';
                    else if (inside.state === 'live' && inside.rev <= run.rev)
                        this.note(tab, inside, { state: 'gone', goneRev: run.rev });
                    if (this.closeCall({ restored: inside.restored }, device)) inside.state = 'either';
                    inside.deleted = { at: this.now, device };
                }
                if ((await finish(history.remove(store, tab, row))) === false) entry.state = 'either';
                return `${kind} ${tab.char} ${id} at ${rev}`;
            }
            case 'finish': {
                const shown = history.finish ? await finish(history.list(store, tab)) : [];
                if (shown.length === 0) return null;
                const row = shown[op.pick % shown.length];
                const { id, rev } = history.rowOf(row);
                const entry = this.model.get(this.key(kind, tab, id));
                if (rev >= entry.rev) {
                    entry.finishedAt = rev;
                    tab.finishing.push(entry);
                }
                await finish(history.finish(store, tab, row));
                return `${kind} ${tab.char} ${id} at ${rev}`;
            }
            case 'mergeOld':
            case 'merge': {
                const shown = history.merge ? await finish(history.list(store, tab)) : [];
                if (shown.length < 2) return null;
                const from = shown[op.pick % shown.length];
                const rest = shown.filter((row) => row !== from);
                const into = rest[(op.pick >> 3) % rest.length];
                const old = op.t === 'mergeOld';
                if (old && history.holds(from).some((run) => oldRuns.has(run.id))) return null;
                const before = this.tabs.filter((entry) => entry.device === device);
                if (old) {
                    if (before.some(({ holds }) => holds.refuse || holds.refuseReads || holds.start)) return null;
                    for (const other of before) await this.land(other);
                }
                const [taken, taker] = [from, into].map((row) => this.model.get(this.key(kind, tab, row.id)));
                for (const run of history.holds(from)) {
                    const entry = this.model.get(this.key(kind, tab, run.id));
                    // Deleted elsewhere, and merged here before that was heard of
                    if (entry.state === 'gone') entry.state = 'either';
                    if (this.closeCall({ restored: entry.restored }, device)) entry.state = 'either';
                    entry.merges = (entry.merges || 0) + 1;
                }
                taken.deleted = { at: this.now, device };
                const label = `${old ? 'as 3.105.0 ' : ''}${kind} ${tab.char} ${from.id} (${taken.state}) into ${into.id} (${taker.state})`;
                if ((await finish(history[op.t](store, tab, [from, into]))) === false) taken.state = 'either';
                // The page that did it closes, and this build opens
                if (old) for (const other of before) await this.reload(other, false, false);

                return label;
            }
            case 'restore': {
                const scope = `${kind}|${history.perCharacter ? tab.char : '*'}|`;
                const gone = [...this.model].filter(
                    ([key, entry]) => key.startsWith(scope) && entry.state === 'gone' && entry.row
                );
                if (!history.restore || gone.length === 0) return null;
                const [key, entry] = gone[op.pick % gone.length];
                const faulty = tab.holds.refuse || tab.holds.refuseReads || Boolean(tab.holds.start);
                if (faulty) return null;
                await this.land(tab);
                // Every row of the backup is put back: also one another device deleted and this one still shows
                const rows = await finish(history.restore(store, tab, entry.row));
                for (const { id, rev } of rows.flatMap((row) => history.holds?.(row) ?? [history.rowOf(row)])) {
                    const back = this.model.get(scope + id);
                    if (back.state === 'gone') {
                        const state = this.closeCall(back, device) ? 'either' : 'live';
                        Object.assign(back, { state, rev, revSoft: false });
                    }
                    back.restored = { at: this.now, device };
                    // The backup's copy may be from before it was finished, and the finished one deleted
                    delete back.finishedAt;
                }
                await this.reload(tab, false);
                return key;
            }
            case 'clear': {
                const shown = new Map(
                    (await finish(history.list(store, tab)))
                        .flatMap((row) => history.holds?.(row) ?? [history.rowOf(row)])
                        .map(({ id, rev }) => [id, rev])
                );
                const scope = `${kind}|${history.perCharacter ? tab.char : '*'}|`;
                for (const [key, entry] of this.model) {
                    if (!key.startsWith(scope) || entry.state === 'gone') continue;
                    const rev = shown.get(key.slice(scope.length));
                    // A clear by epoch also takes the rows this tab never saw
                    if (rev === undefined || rev < entry.rev) entry.state = 'either';
                    else this.note(tab, entry, { state: 'gone', goneRev: rev });
                    if (this.closeCall({ restored: entry.restored }, device)) entry.state = 'either';
                    entry.deleted = { at: this.now, device };
                }
                const cleared = await finish(history.clear(store, tab));
                if (cleared === false) {
                    for (const [key, entry] of this.model) if (key.startsWith(scope)) entry.state = 'either';
                }
                return `${kind} ${tab.char} ${cleared}`;
            }
            case 'switch': {
                // As data-manager does: the departing character's writes first
                await finish(tab.storage.flushAll());
                tab.emit('character_switching');
                for (const name of this.kinds) HISTORIES[name].leave?.(tab.histories[name]);
                tab.char = CHARS[(CHARS.indexOf(tab.char) + 1) % CHARS.length];
                tab.emit('character_switched');
                return tab.char;
            }
            case 'reload':
            case 'crash':
                await this.reload(tab, op.t === 'crash');
                return '';
            // The page closes on what it was still to write: only its teardown can land that
            case 'leave':
                await this.reload(tab, false, false);
                return '';
            case 'failReads':
                tab.holds.refuseReads = true;
                return '';
            case 'failWrites':
                tab.holds.refuse = true;
                return '';
            case 'heal':
                this.heal(tab);
                return '';
            case 'block': {
                if (tab.holds.start) return null;
                tab.holds.start = new Promise((resolve) => {
                    tab.unblock = resolve;
                });
                return '';
            }
            case 'push':
            case 'pull': {
                if (!tab.sync) return null;
                return this.exchange(tab, op.t, op.startup);
            }
            default:
                throw new Error(op.t);
        }
    }

    /**
     * Whether the last deletion or restore of a row was made moments ago on another device: a clock a couple of
     * minutes out is not corrected, so which came first is not known
     */
    closeCall(entry, device) {
        return [entry.deleted, entry.restored].some(
            (act) => act && act.device !== device && this.now - act.at < 5 * 60_000
        );
    }

    async exchange(tab, what, startup = false) {
        const outcome = await finish(
            what === 'push'
                ? tab.sync.push({ silent: true, unattended: true })
                : tab.sync.pull({ silent: true, startup }),
            400_000
        );
        const latched = tab.storage.restorePendingStores().length > 0 || tab.storage._restorePendingKeys.size > 0;
        if (latched) {
            // The page says to reload: what is done before that is not kept, so the player does
            await this.reload(tab, false);
        }
        const label = `${outcome?.ok} ${outcome?.reason ?? ''}${latched ? ' (reloaded)' : ''}`;
        return label;
    }

    heal(tab) {
        tab.holds.refuseReads = false;
        tab.holds.refuse = false;
        if (tab.holds.start) {
            tab.holds.start = null;
            tab.unblock();
        }
    }

    async reload(tab, crash, wait = true) {
        const faulty = tab.holds.refuse || tab.holds.refuseReads || Boolean(tab.holds.start);
        const char = tab.char;
        if (wait && !crash && !faulty) await this.land(tab);
        // Changes not known to have reached the disk may or may not have
        for (const entry of tab.unlanded) entry.state = 'either';
        tab.unlanded = [];
        for (const entry of tab.finishing) delete entry.finishedAt;
        const closing = tab.close({ crash });
        this.heal(tab);
        await finish(closing);
        const index = this.tabs.indexOf(tab);
        this.tabs[index] = await new Tab(tab.device, char).open(this.kinds);
    }

    /** Wait until everything this tab was asked to save is on disk */
    async land(tab) {
        for (let round = 0; round < 12; round += 1) {
            await vi.advanceTimersByTimeAsync(5_000);
            await finish(tab.storage.flushAll());
            if (tab.storage.pendingWriteCount() === 0) {
                await vi.advanceTimersByTimeAsync(4_000);
                await finish(tab.storage.flushAll());
                if (tab.storage.pendingWriteCount() === 0) break;
            }
        }
        tab.unlanded = [];
        tab.finishing = [];
    }

    /** Everything heals, every tab closes in order, and the devices sync until nothing moves */
    async settle() {
        for (const tab of this.tabs) this.heal(tab);
        for (const tab of [...this.tabs]) {
            this.act(tab.device);
            this.pass(60_000);
            this.act(tab.device);
            await this.reload(tab, false);
        }
        if (this.sync) {
            for (let round = 0; round < 4; round += 1) {
                for (const device of this.lastFirst ? [...this.devices].reverse() : this.devices) {
                    const tab = () => this.tabs.find((entry) => entry.device === device);
                    this.act(device);
                    this.pass(20 * 60_000);
                    this.act(device);
                    // A page load pulls first, and takes what an unattended push only merged into the upload
                    await this.exchange(tab(), 'pull', true);
                    await this.exchange(tab(), 'push');
                    await this.land(tab());
                }
            }
        }
        for (const tab of [...this.tabs]) {
            this.act(tab.device);
            await this.reload(tab, false);
        }
    }

    /**
     * Nobody changes anything any more: pages load, save what they hold, and sync, while jumps of time make old
     * deletions run out: none, a deletion's month, or also the two of one undone. The uploads must stop: a record the devices keep correcting for each other goes up for ever
     * @param {number} rounds - Rounds after the last jump
     * @returns {Promise<string[]>} What never came to rest
     */
    async quiet(rounds) {
        const jumps = Array(this.jumps).fill(35);
        const wrote = [];
        for (let round = 0; round < jumps.length * 3 + rounds; round += 1) {
            if (round % 3 === 0 && jumps[round / 3]) this.pass(jumps[round / 3] * 24 * HOUR);
            for (const device of this.lastFirst ? [...this.devices].reverse() : this.devices) {
                const tab = () => this.tabs.find((entry) => entry.device === device);
                this.act(device);
                this.pass(20 * 60_000);
                this.act(device);
                // Some devices play one character only, and one may be played on none: what has run out stays there
                const index = this.devices.indexOf(device);
                tab().char = CHARS[this.idle ? 1 : (index % 3 === 0 ? round : index) % 2];
                await this.reload(tab(), false);
                for (const kind of this.kinds) await finish(HISTORIES[kind].resave?.(tab().histories[kind]));
                await this.land(tab());
                for (const what of ['pull', 'push']) {
                    const before = gist.etag;
                    const was = gist.state?.payload;
                    await this.exchange(tab(), what, what === 'pull');
                    if (gist.etag === before) continue;
                    wrote.push(round - jumps.length * 3);
                    this.lastWrite = `${device.name} ${was} -> ${gist.state.payload}`;
                }
                await this.land(tab());
            }
        }
        this.restedAt = Math.max(-jumps.length * 3, ...wrote);
        return this.restedAt >= rounds - 6 ? [`NEVER settles: last upload in round ${this.restedAt} of ${rounds}`] : [];
    }

    /** @returns {Promise<string[]>} Where a device disagrees with the model */
    async verdict() {
        const wrong = [];
        this.compared = 0;
        for (const tab of this.tabs) {
            this.act(tab.device);
            const name = `${tab.device.name}${this.tabs.indexOf(tab)}`;
            for (const char of CHARS) {
                if (tab.char !== char) {
                    tab.emit('character_switching');
                    for (const kind of this.kinds) HISTORIES[kind].leave?.(tab.histories[kind]);
                    tab.char = char;
                    tab.emit('character_switched');
                }
                for (const kind of this.kinds) {
                    const history = HISTORIES[kind];
                    if (history.ready) await vi.advanceTimersByTimeAsync(200);
                    if (!history.perCharacter && char !== CHARS[0]) continue;
                    const shown = new Map();
                    const inside = new Map();
                    const finished = new Set();

                    for (const row of await finish(history.list(tab.histories[kind], tab))) {
                        const { id, rev } = history.rowOf(row);
                        if (shown.has(id)) wrong.push(`${name} ${kind} ${char} ${id} shown twice`);
                        shown.set(id, rev);
                        for (const run of history.holds?.(row) ?? []) {
                            if (inside.has(run.id)) wrong.push(`${name} ${kind} ${char} ${run.id} DOUBLED`);
                            if (run.finished) finished.add(run.id);
                            inside.set(run.id, Math.max(run.rev, inside.get(run.id) ?? 0));
                        }
                    }
                    const problem = await history.check?.(tab.histories[kind]);
                    if (problem) wrong.push(`${name} ${kind} ${char} ${problem}`);
                    const scope = `${kind}|${history.perCharacter ? char : '*'}|`;
                    for (const [key, entry] of this.model) {
                        if (!key.startsWith(scope) || entry.state === 'either') continue;
                        const id = key.slice(scope.length);
                        // One merged into another is there too
                        const rev = entry.state === 'live' ? (inside.get(id) ?? shown.get(id)) : shown.get(id);
                        this.compared += 1;
                        if (entry.state === 'gone') {
                            if (rev !== undefined) wrong.push(`${name} ${kind} ${char} ${id} BACK at ${rev}`);
                        } else if (rev === undefined) wrong.push(`${name} ${kind} ${char} ${id} LOST`);
                        else if (rev < entry.rev && !entry.revSoft)
                            wrong.push(`${name} ${kind} ${char} ${id} OLD ${rev} of ${entry.rev}`);
                        else if (entry.finishedAt === entry.rev && !entry.revSoft && !finished.has(id))
                            wrong.push(`${name} ${kind} ${char} ${id} OPEN again`);
                    }
                }
            }
        }
        return wrong;
    }
}

const WEIGHTS = {
    add: 6,
    advance: 5,
    delete: 3,
    clear: 0.25,
    switch: 1,
    reload: 1.2,
    crash: 0.4,
    failReads: 0.5,
    failWrites: 0.6,
    block: 0.4,
    heal: 1.6,
    push: 3,
    pull: 3,
    restore: 0,
    merge: 0,
    mergeOld: 0,
    finish: 0,
    leave: 0,
};

/** The operations of one seed, as plain data */
function operationsOf(seed, { length, sync, weights = WEIGHTS, tabs = 4 }) {
    const random = randomOf(seed);
    const int = (n) => Math.floor(random() * n);
    const choices = Object.entries(weights).filter(([t]) => sync || (t !== 'push' && t !== 'pull'));
    const total = choices.reduce((sum, [, weight]) => sum + weight, 0);
    const ops = [];
    let deletes = 0;
    // A history long enough that a handful of deletions is never refused as a mass delete
    for (let id = 1; id <= 14; id += 1) ops.push({ t: 'add', tab: 0, kind: 0, id, ms: HOUR });
    if (sync)
        ops.push(
            { t: 'push', tab: 0, kind: 0, ms: 1000, wait: 5000 },
            { t: 'pull', tab: 2, kind: 0, ms: 1000, wait: 5000 }
        );
    for (let index = 0; index < length; index += 1) {
        let at = random() * total;
        let t = choices[0][0];
        for (const [name, weight] of choices) {
            at -= weight;
            if (at < 0) {
                t = name;
                break;
            }
        }
        if (t === 'delete' && (deletes += 1) > 5) t = 'add';
        ops.push({
            t,
            tab: int(tabs),
            kind: int(8),
            pick: int(1000),
            id: 100 + index,
            startup: random() < 0.4,
            ms: [5, 700, 4000, 60_000, 2 * HOUR][int(5)],
            wait: [0, 0, 300, 3500, 12_000][int(5)],
        });
    }
    return ops;
}

async function play(ops, options) {
    const world = new World(options);
    await world.start();
    for (const op of ops) await world.run(op);
    await world.settle();
    const wrong = await world.verdict();
    if (options.quiet) wrong.push(...(await world.quiet(options.quiet)));
    return { wrong, world };
}

/** Remove operations while the same kind of failure remains */
async function shrink(ops, options, matches) {
    let best = ops;
    for (let size = Math.max(1, Math.floor(best.length / 2)); size >= 1; size = Math.floor(size / 2)) {
        for (let from = 0; from < best.length;) {
            const candidate = [...best.slice(0, from), ...best.slice(from + size)];
            let still = false;
            try {
                still = matches((await play(candidate, options)).wrong);
            } catch {
                still = false;
            }
            if (still) best = candidate;
            else from += size;
        }
    }
    return best;
}

const signature = (line) =>
    line
        .replace(/^(\w)\d+ /, '')
        .replace(/ c\d r\d+ /, ' ')
        .replace(/\d+/g, '#');

const quiet = [];
beforeAll(() => {
    if (OLD_BUILD) {
        for (const path of [
            'core/dom-observer.js',
            'core/settings-storage.js',
            'core/websocket.js',
            'utils/yield-to-browser.js',
            'utils/toast.js',
            'utils/choice-dialog.js',
            'utils/adoption-consent.js',
            'features/sync/pull-summary-panel.js',
            'features/sync/sync-compress.js',
            'features/sync/gist-client.js',
        ]) {
            vi.doMock(`${OLD_BUILD}/${path}`, async () => ({ ...(await import(/* @vite-ignore */ `../../${path}`)) }));
        }
    }
    vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        now: START,
    });
    for (const level of ['warn', 'error', 'log', 'info']) {
        quiet.push(vi.spyOn(console, level).mockImplementation(() => {}));
    }
});
afterAll(() => {
    for (const spy of quiet) spy.mockRestore();
    vi.useRealTimers();
});

/** Disk faults off: chat has a known loss when a failed write meets a takeover of the same character */
const NO_FAULTS = { failWrites: 0, failReads: 0, block: 0 };
const CLOSING = { ...NO_FAULTS, restore: 3, merge: 3, finish: 2, leave: 1.5 };
const MERGED_OLD = { ...CLOSING, merge: 2, mergeOld: 4 };
const skewOf = (seed) => [0, 0, 90_000, -90_000, 3 * HOUR, -3 * HOUR][seed % 6];
const caseOf = (kinds, seed, sync, weights, devices = 2) => ({
    // Which device syncs first once all are done
    options: {
        kinds,
        sync,
        skew: skewOf(seed),
        tabsPerDevice: 2,
        devices,
        lastFirst: seed % 4 > 1,
        jumps: seed % 3,
        idle: seed % 2 === 0,
        quiet: Number(process.env.SAVED_DATA_QUIET || 0),
    },
    ops: operationsOf(seed, { length: 30, sync, weights: { ...WEIGHTS, ...weights }, tabs: devices * 2 }),
});

describe('random orders end where the model says', () => {
    // Each enhancement seed lost a session, or brought a deleted one back, before the sessions had a sync merge
    test.each([
        ['loot', 3, true, {}, 2],
        ['loot', 3023, true, NO_FAULTS, 2],
        ['archive', 35, true, {}, 2],
        ['archive', 41, true, {}, 2],
        ['ledger', 3, true, {}, 2],
        ['chat', 32, false, NO_FAULTS, 2],
        ['enhancement', 5, true, NO_FAULTS, 2],
        ['enhancement', 142, true, NO_FAULTS, 2],
        ['enhancement', 63, true, { ...NO_FAULTS, restore: 3 }, 3],
        // ...and these one merged by hand into another
        ['enhancement', 126, true, { ...NO_FAULTS, restore: 3, merge: 3 }, 2],
        ['enhancement', 213, true, { ...NO_FAULTS, restore: 3, merge: 3 }, 3],
        // ...and these finished a session, or closed the page on what it was still to write: a finished one was open
        // again, a merged one counted twice
        ['enhancement', 3, true, CLOSING, 2],
        ['enhancement', 5, true, CLOSING, 2],
        ['enhancement', 2, true, CLOSING, 3],
        // ...and these hold sessions merged by a build that kept no record of the runs: one lost, one short, two
        // counted twice
        ['enhancement', 14, true, MERGED_OLD, 2],
        ['enhancement', 19, true, MERGED_OLD, 2],
        ['enhancement', 60, true, MERGED_OLD, 2],
        ['enhancement', 20, true, MERGED_OLD, 3],
    ])('%s, seed %i', async (kind, seed, sync, weights, devices) => {
        const { ops, options } = caseOf([kind], seed, sync, weights, devices);
        const { wrong, world } = await play(ops, options);
        expect(wrong, world.log.join('\n')).toEqual([]);
        expect(world.compared).toBeGreaterThan(10);
    });
});

describe('uploads stop once nobody changes anything', () => {
    // Each went on for ever before the merge gave one answer on every device: over the order of the
    // sessions, or over the expired deletions of a character played on none of them
    test.each([
        [8, 3],
        [20, 3],
        [14, 4],
    ])('enhancement, seed %i, %i devices', async (seed, devices) => {
        const { ops, options } = caseOf(['enhancement'], seed, true, { ...NO_FAULTS, restore: 3, merge: 3 }, devices);
        const { wrong } = await play(ops, { ...options, quiet: 10 });
        expect(wrong).toEqual([]);
        expect(JSON.parse(gist.state.payload).syncScope).toBe('everything');
    });
});

// Longer runs by hand, for a change to any saved history, its sync or storage
const FUZZ = process.env.SAVED_DATA_FUZZ;

describe.runIf(FUZZ)('long run (SAVED_DATA_FUZZ=kind:first:count[:nosync|three|four])', () => {
    test('random orders', async () => {
        const [kindList, first, count, mode] = FUZZ.split(':');
        const kinds = kindList.split('+');
        const budget = Number(process.env.SAVED_DATA_SECONDS || 50) * 1000;
        const real = process.hrtime.bigint;
        const began = real();
        const elapsed = () => Number(real() - began) / 1e6;
        const found = new Map();
        let ran = 0;
        let operations = 0;
        const out = [];
        const rows = { compared: 0, live: 0, gone: 0, either: 0 };
        for (let seed = Number(first); seed < Number(first) + Number(count) && elapsed() < budget; seed += 1) {
            const weights = JSON.parse(process.env.SAVED_DATA_WEIGHTS || '{}');
            const { ops, options } = caseOf(kinds, seed, mode !== 'nosync', weights, { three: 3, four: 4 }[mode] ?? 2);
            ran += 1;
            operations += ops.length;
            let wrong;
            try {
                const played = await play(ops, options);
                wrong = played.wrong;
                rows.compared += played.world.compared;
                for (const entry of played.world.model.values()) rows[entry.state] += 1;
            } catch (error) {
                wrong = [`THROW ${error.stack.split('\n').slice(0, 4).join(' | ')}`];
            }
            if (wrong.length === 0) continue;
            for (const name of ['LOST', 'DOUBLED', 'OPEN', 'BACK', 'OLD', 'running', 'THROW', 'NEVER']) {
                if (wrong.some((line) => line.includes(name))) rows[name] = (rows[name] || 0) + 1;
            }
            if (process.env.SAVED_DATA_COUNT) continue;
            const sign = signature(wrong[0]);
            const entry = found.get(sign) || { seeds: [], best: null };
            entry.seeds.push(seed);
            found.set(sign, entry);
            if (entry.best || wrong[0].startsWith('THROW')) {
                entry.best ??= wrong[0];
                continue;
            }
            const small = await shrink(ops, options, (list) => list.some((line) => signature(line) === sign));
            const again = await play(small, options);
            entry.best = `skew ${options.skew}\n   ${again.world.log.join('\n   ')}\n   => ${again.wrong.join('; ')}\n   ${process.env.SAVED_DATA_TRACE ? again.world.lastWrite : ''}`;
        }
        out.push(
            `${kinds} ran ${ran} seeds, ${operations} operations, ${(elapsed() / 1000).toFixed(1)} s, rows ${JSON.stringify(rows)}`
        );
        for (const [sign, { seeds, best }] of found)
            out.push(`\n### ${sign} x${seeds.length} seeds ${seeds.slice(0, 8)}\n${best}`);
        process.stdout.write(`${out.join('\n')}\n`);
    }, 600_000);
});
