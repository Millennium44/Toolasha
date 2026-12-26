import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({
    values: { sync_enabled: true, sync_token: 'ghp_secret', sync_scope: 'settings', sync_auto: false },
    /** Setting-change listeners by key, so a test can fire one the way config does */
    listeners: {},
}));

/** How many times the manager dropped the gist client's kept chunks */
const rawCache = vi.hoisted(() => ({ clears: 0 }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => settings.values[key] ?? fallback,
        onSettingChange: (key, callback) => {
            (settings.listeners[key] ||= []).push(callback);
        },
        offSettingChange: (key, callback) => {
            settings.listeners[key] = (settings.listeners[key] || []).filter((entry) => entry !== callback);
        },
    },
}));

const character = vi.hoisted(() => ({ id: 'char-A' }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => character.id },
}));

/** `unreadable`: keys whose read fails (tryGet answers null); `damaged`: those storage reports damaged on disk */
const stored = vi.hoisted(() => ({ map: {}, putAlls: [], unreadable: new Set(), damaged: [] }));
/** What the manager did to storage, in order, so a test can see when it did it */
const storageCalls = vi.hoisted(() => []);
vi.mock('../../core/storage.js', () => ({
    default: {
        flushAll: async () => {
            storageCalls.push('flushAll');
            if (payload.pendingText !== undefined) {
                payload.text = payload.pendingText;
                payload.pendingText = undefined;
            }
        },
        // A record that cannot be read answers the default, as the real one does, and nobody is told
        get: async (key, _store, fallback = null) =>
            stored.unreadable.has(key) ? fallback : (stored.map[key] ?? fallback),
        // As the real one answers: found or not, and null for a read that could not be made
        tryGet: async (key) => {
            if (stored.unreadable.has(key)) return null;
            const value = stored.map[key];
            return value != null ? { found: true, value } : { found: false, value: null };
        },
        // As the real one: one transaction for every key, and null (never a partial map) when any read fails
        tryGetMany: async (keys) => {
            if (keys.some((key) => stored.unreadable.has(key))) return null;
            return new Map(
                keys.map((key) => {
                    const value = stored.map[key];
                    return [key, value != null ? { found: true, value } : { found: false, value: null }];
                })
            );
        },
        parseJSON: (raw, _key, fallback = null) => raw ?? fallback,
        damagedRecords: () => stored.damaged.map((key) => ({ store: 'settings', key })),
        // As the real ones: a write or delete only over a record that is still damaged
        putIfDamaged: async (key, _store, value, companions) => {
            storageCalls.push(`putIfDamaged:${key}`);
            if (!stored.damaged.includes(key)) return { written: false, reason: 'readable' };
            stored.map[key] = value;
            // One transaction: the companions (a map's stamps, a record's tombstones) land with it
            Object.assign(stored.map, companions || {});
            stored.damaged = stored.damaged.filter((damagedKey) => damagedKey !== key);
            return { written: true };
        },
        deleteIfDamaged: async (key) => {
            storageCalls.push(`deleteIfDamaged:${key}`);
            if (!stored.damaged.includes(key)) return { deleted: false, reason: 'readable' };
            delete stored.map[key];
            stored.damaged = stored.damaged.filter((damagedKey) => damagedKey !== key);
            return { deleted: true };
        },
        finishRestore: (written) => storageCalls.push(`finishRestore:${[...written.get('settings')].join(',')}`),
        set: async (key, value) => {
            stored.map[key] = value;
        },
        // Sync bookkeeping goes down the bulk path, which the restore latch
        // does not cover — see `rememberLocal` in sync-manager.js
        putAll: async (_store, entries) => {
            if (stored.failPutAllKey && stored.failPutAllKey in entries) return 0;
            stored.putAlls.push(Object.keys(entries));
            for (const [key, value] of Object.entries(entries)) {
                stored.map[key] = value;
                // Written over: what was damaged on disk is not what the key holds now
                stored.unreadable.delete(key);
                stored.damaged = stored.damaged.filter((damagedKey) => damagedKey !== key);
            }
            return Object.keys(entries).length;
        },
    },
}));

vi.mock('../../utils/persisted-record.js', () => ({
    flushPersistedRecords: async () => storageCalls.push('flushPersistedRecords'),
}));

const toasts = vi.hoisted(() => []);
vi.mock('../../utils/toast.js', () => ({
    showToast: (message, options) => {
        const toast = { message, ...options };
        toasts.push(toast);
        return {
            // As the real one: gone, and its `onClose` told that the script did it
            dismiss: () => {
                toast.dismissed = true;
                toast.onClose?.('programmatic');
            },
        };
    },
}));

const reloadPrompts = vi.hoisted(() => []);
vi.mock('../../core/reload-log.js', () => ({
    recordReloadPrompt: (prompt) => {
        const entry = { ...prompt, outcome: 'unknown' };
        reloadPrompts.push(entry);
        return { settle: (outcome) => (entry.outcome = outcome) };
    },
}));

const dialog = vi.hoisted(() => ({ answer: null, calls: 0, last: null }));
vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: async (question) => {
        dialog.calls += 1;
        dialog.last = question;
        return dialog.answer;
    },
}));

const payload = vi.hoisted(() => ({ text: '{"local":1}' }));
// The sliced variants answer as the plain ones do; these fakes hold no work worth slicing
const withSlicedPayload = vi.hoisted(() => (mod) => ({
    ...mod,
    addsToRemoteSliced: async (...args) => mod.addsToRemote(...args),
    mergeForUploadSliced: async (...args) => mod.mergeForUpload(...args),
    wholeKeyHashesSliced: async (...args) => mod.wholeKeyHashes(...args),
    exchangeBaselineSliced: async (...args) => mod.exchangeBaseline(...args),
    registeredKeysDivergeSliced: async (...args) => mod.registeredKeysDiverge(...args),
    contentHashSliced: async (...args) => mod.contentHash(...args),
    // The real sliced parse answers as `JSON.parse` does, which is what these texts are fed to
    parsePayloadSliced: async (text) => JSON.parse(text),
    learnExternalKeysFromTextSliced: async (...args) => mod.learnExternalKeysFromText?.(...args) ?? false,
}));
vi.mock('./sync-payload.js', () => {
    const mod = {
        resetLeftOutLogForTests: () => {},
        retryPendingDisplacedDeletes: async (deletedOut) => {
            deletedOut?.push(...(payload.retryDeletes || []));
            payload.retries = (payload.retries || 0) + 1;
            return payload.outstandingDeletes || 0;
        },
        // Read by the write counter in sync-dirty.js, which this storage fake never feeds
        payloadCarriesKey: () => true,
        buildPayloadJSON: async (scope) => {
            storageCalls.push('buildPayloadJSON');
            (payload.builtScopes ??= []).push(scope);
            if (payload.buildWait) await payload.buildWait;
            return payload.text;
        },
        applyPayload: async (json, options) => {
            payload.applyCalls = (payload.applyCalls || 0) + 1;
            payload.applied = json;
            payload.applyOptions = options;
            if (payload.applyWait) await payload.applyWait;
            return {
                restored: {},
                failed: payload.failed ?? [],
                complete: payload.complete ?? true,
                merged: payload.merged ?? [],
                mergeFailed: payload.mergeFailed ?? [],
                mergeHeld: payload.mergeHeld ?? [],
                // Undefined unless a test sets it: a result without counts is taken as having written
                expected: payload.expected,
                unchanged: payload.unchanged,
                deleted: payload.deleted,
                // Undefined unless a test sets it: a result without the count is taken as having latched
                latched: payload.latched,
                latchedKeys: payload.latchedKeys,
                exportedAt: null,
                applied: payload.appliedText ?? json,
            };
        },
        // Content hash, as the real one: the exportedAt stamp does not participate
        contentHash: (text) => `h:${String(text).replace(/"exportedAt":"[^"]*",/, '')}`,
        addsToRemote: (local, remote) => payload.addsToRemote?.(local, remote) ?? local !== remote,
        // Opaque payload text here: the merged upload is the two texts side by side
        mergeForUpload: (local, remote) => {
            if (payload.mergeThrows) throw payload.mergeThrows;
            payload.uploadMerges = (payload.uploadMerges || 0) + 1;
            return {
                text: `${remote}+${local}`,
                remoteAdds: payload.remoteAdds ?? local !== remote,
                dropsFromRemote: payload.drops ?? false,
            };
        },
        restampRestoredSettings: () => {},
        assertExternalKeysSaved: async () => payload.assertSaved?.(),
        // A download that teaches this device another script's key prefixes (see sync-external-keys.test.js)
        learnExternalKeysFromText: (text) => payload.learns?.(text) ?? false,
        // Repairing a damaged record from the gist (the real ones are tested in sync-repair.test.js)
        readGistRecord: async (text, store, key) => payload.gistRecord?.(text, store, key) ?? { state: 'absent' },
        learnGistExternalKeys: async (text) => payload.learnGist?.(text) ?? { ok: true },
        RESTORED_BASELINE: '\u0000restoredAt',
        exchangeBaseline: (uploaded, local) => ({ uploaded, local }),
        // Opaque payloads hold no registered history to cut
        registeredKeysDiverge: (local, baseline) => payload.registeredDiverge?.(local, baseline) ?? false,
        pushTrimsRegisteredKeys: () => false,
        trimmedRegisteredKeys: () => [],
        wholeKeyHashes: (text) => payload.hashes ?? { of: text },
        // The older raw-text hash, which the manifest gate also accepts
        hashPayload: (text) => `raw:${text}`,
    };
    return {
        ...withSlicedPayload(mod),
        // Each text hashed, by which variant: a pull hashes its download once, and in slices
        contentHash: (text) => {
            (payload.plainHashed ||= []).push(text);
            return mod.contentHash(text);
        },
        contentHashSliced: async (text) => {
            (payload.slicedHashed ||= []).push(text);
            return mod.contentHash(text);
        },
        // A wait a test can hold open: the hashing of the download, after the import and before the record
        wholeKeyHashesSliced: async (text) => {
            payload.hashCalls = (payload.hashCalls || 0) + 1;
            if (payload.hashWait) await payload.hashWait;
            return mod.wholeKeyHashes(text);
        },
    };
});

const gist = vi.hoisted(() => ({
    found: null,
    read: null,
    readWait: null,
    readCalls: 0,
    readError: null,
    writeError: null,
    writeWait: null,
    writeAttempts: 0,
    writes: [],
    readOptions: [],
    remoteEtag: null,
    remoteFiles: null,
    writeEtag: undefined,
    writeFiles: undefined,
    findServers: [],
    findError: null,
    inspected: [],
    inspectError: null,
    inspect: null,
    headReads: 0,
    versionFromWrite: undefined,
}));

class FakeGistError extends Error {
    // As the real one: extra context lands on the error
    constructor(kind, message, details = {}) {
        super(message);
        this.kind = kind;
        Object.assign(this, details);
    }
}

vi.mock('./gist-client.js', () => ({
    clearRawFileCache: () => {
        rawCache.clears += 1;
    },
    GistError: FakeGistError,
    chunkPayload: (text) => [text],
    readSyncGistRevision: async (_token, _id, version) => {
        if (gist.revisions?.[version]) return gist.revisions[version];
        throw new Error('no revisions in this fake');
    },
    findSyncGist: async (_token, server) => {
        gist.findServers.push(server);
        if (gist.findError) throw gist.findError;
        return gist.found;
    },
    inspectSyncGist: async (_token, id) => {
        gist.inspected.push(id);
        if (gist.inspectError) throw gist.inspectError;
        return { id, isSyncGist: true, server: null, ...gist.inspect };
    },
    // The gist's newest version, read without its files: as `readSyncGist` reports it
    readGistHead: async () => {
        gist.headReads += 1;
        return gist.headVersion ?? gist.lastWriteVersion ?? null;
    },
    readSyncGist: async (_token, _id, options) => {
        gist.readCalls += 1;
        gist.readOptions.push(options);
        if (gist.readWait) await gist.readWait;
        if (gist.readError) throw gist.readError;
        // GitHub's answer to a conditional read of an unchanged gist
        if (options?.etag && options.etag === gist.remoteEtag) return { notModified: true, etag: options.etag };
        // The head version only once a write has produced one, or a test names it
        const head = gist.headVersion ?? gist.lastWriteVersion;
        const current = head ? { version: head, ...gist.read } : gist.read;
        return gist.remoteEtag ? { ...current, etag: gist.remoteEtag, files: gist.remoteFiles } : current;
    },
    writeSyncGist: async (_token, id, manifest, chunks, previous, known, options) => {
        gist.writeAttempts += 1;
        if (gist.writeWait) await gist.writeWait;
        if (gist.writeError) throw gist.writeError;
        // The listing the real write fetches first, when a test says what it shows
        if (
            options?.isAhead &&
            gist.listingVersion !== undefined &&
            options.isAhead({ version: gist.listingVersion })
        ) {
            throw new FakeGistError('behind', 'The sync gist has changes this device has not taken yet.');
        }
        gist.writeHook?.(options);
        if (gist.writeAsk) await gist.writeAsk(options);
        gist.writes.push({ id, manifest, chunks, previous, known, options });
        const intervening = gist.interveningQueue?.shift() ?? [];
        // A write that replaced others has a version of its own (GitHub always gives one); others stay as before
        const version = gist.writeVersion ?? (intervening.length ? `vWrite${gist.writes.length}` : undefined);
        if (version) gist.lastWriteVersion = version;
        return {
            version,
            id: id ?? 'created-id',
            updatedAt: 'now',
            etag: gist.writeEtag,
            files: gist.writeFiles,
            syncSeq: gist.writeSeq ?? manifest.syncSeq,
            // Whether the version came from the write's own response (the real write's history), not a relisting
            versionFromWrite: Boolean(version) && gist.versionFromWrite === true,
            // Versions another device wrote between this write's listing and the write, one list per write
            intervening,
        };
    },
}));

// The panel is a floating-panel shell; the manager only has to hand it a click
const panelOpens = vi.hoisted(() => []);
vi.mock('./pull-summary-panel.js', () => ({
    openPullSummaryPanel: () => panelOpens.push(1),
}));

const { default: performanceMonitor } = await import('../../utils/performance-monitor.js');
const { lastPullSummary, clearPullSummary, rememberPullSummary } = await import('./pull-summary.js');
const { default: syncManager, isNewer, SyncManager } = await import('./sync-manager.js');

beforeEach(() => {
    settings.values = { sync_enabled: true, sync_token: 'ghp_secret', sync_scope: 'settings', sync_auto: false };
    stored.map = {};
    stored.putAlls = [];
    stored.failPutAllKey = null;
    stored.unreadable = new Set();
    stored.damaged = [];
    storageCalls.length = 0;
    toasts.length = 0;
    reloadPrompts.length = 0;
    dialog.answer = null;
    dialog.last = null;
    dialog.calls = 0;
    payload.retries = 0;
    payload.outstandingDeletes = 0;
    payload.drops = false;
    payload.mergeThrows = null;
    payload.text = '{"local":1}';
    payload.builtScopes = [];
    payload.pendingText = undefined;
    payload.applied = undefined;
    payload.applyCalls = 0;
    payload.applyWait = null;
    payload.hashCalls = 0;
    payload.hashWait = null;
    payload.plainHashed = [];
    payload.slicedHashed = [];
    payload.applyOptions = undefined;
    payload.hashes = undefined;
    payload.addsToRemote = undefined;
    payload.uploadMerges = 0;
    payload.remoteAdds = undefined;
    payload.buildWait = null;
    payload.appliedText = undefined;
    payload.merged = [];
    payload.mergeFailed = [];
    payload.mergeHeld = [];
    payload.expected = undefined;
    payload.unchanged = undefined;
    payload.latched = undefined;
    payload.deleted = undefined;
    payload.retryDeletes = undefined;
    payload.latchedKeys = undefined;
    payload.complete = true;
    payload.failed = [];
    gist.found = null;
    gist.read = null;
    gist.readWait = null;
    gist.readCalls = 0;
    gist.readError = null;
    gist.writeError = null;
    gist.writeWait = null;
    gist.writeAttempts = 0;
    gist.writes = [];
    gist.readOptions = [];
    gist.remoteEtag = null;
    gist.remoteFiles = null;
    gist.writeEtag = undefined;
    gist.writeFiles = undefined;
    gist.writeSeq = undefined;
    gist.writeHook = null;
    gist.writeAsk = null;
    gist.revisions = null;
    gist.interveningQueue = null;
    gist.writeVersion = undefined;
    gist.lastWriteVersion = undefined;
    gist.headVersion = undefined;
    gist.headReads = 0;
    gist.versionFromWrite = undefined;
    gist.listingVersion = undefined;
    gist.findServers = [];
    gist.findError = null;
    gist.inspected = [];
    gist.inspectError = null;
    gist.inspect = null;
    syncManager._resetOnceNotices();
    syncManager.failureNotices = [];
    syncManager.rateLimit = null;
    syncManager.unsavedPullAt = null;
    panelOpens.length = 0;
    clearPullSummary();
    syncManager.busy = false;
});

describe('guards', () => {
    test('a push with sync off does nothing and says so', async () => {
        settings.values.sync_enabled = false;
        const result = await syncManager.push();
        expect(result).toEqual({ ok: false, reason: 'disabled' });
        expect(gist.writes).toHaveLength(0);
        expect(toasts[0].kind).toBe('warn');
    });

    test('a push with no token points at where to put one', async () => {
        settings.values.sync_token = '   ';
        const result = await syncManager.push();
        expect(result.reason).toBe('no-token');
        expect(gist.writes).toHaveLength(0);
    });

    test('a second concurrent operation is refused rather than interleaved', async () => {
        syncManager.busy = true;
        syncManager.busySince = Date.now();
        expect((await syncManager.push()).reason).toBe('busy');
    });

    test('a sync wedged busy for long enough is taken over, not honoured forever', async () => {
        // The failure this guards: an abandoned conflict dialog (or a hung
        // request) held `busy` for the rest of the session, and every
        // 15-minute auto-push declined silently for days
        syncManager.busy = true;
        syncManager.busySince = Date.now() - 6 * 60 * 1000;
        const result = await syncManager.push();
        expect(result.ok).toBe(true);
        syncManager.busy = false;
    });
});

describe('push', () => {
    test('creates a gist the first time and remembers its id', async () => {
        const result = await syncManager.push();
        expect(result.ok).toBe(true);
        expect(gist.writes[0].id).toBeNull();
        expect(stored.map.toolasha_sync_gistId).toBe('created-id');
        expect(stored.map.toolasha_sync_lastHash).toBe('h:{"local":1}');
    });

    test('records when this device pushed, apart from the stamp a pull overwrites', async () => {
        await syncManager.push();
        expect(stored.map.toolasha_sync_lastPushedAt).toBe(stored.map.toolasha_sync_lastSyncedAt);
    });

    test('a pull moves the shared stamp but leaves the push stamp where it was', async () => {
        await syncManager.push();
        const pushedAt = stored.map.toolasha_sync_lastPushedAt;

        gist.read = {
            manifest: { exportedAt: '2027-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}' },
            payload: '{"remote":1}',
        };
        await syncManager.pull();

        // "This device applied someone else's export" is not "this device's data is
        // in the gist", which is why the two stamps are kept apart
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2027-02-01T00:00:00.000Z');
        expect(stored.map.toolasha_sync_lastPushedAt).toBe(pushedAt);
    });

    test('adopts a gist the account already has instead of making a second', async () => {
        gist.found = 'existing';
        stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
        await syncManager.push();
        expect(gist.writes[0].id).toBe('existing');
    });

    test('a silent push skips when nothing changed since the last one', async () => {
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        const result = await syncManager.push({ silent: true });
        expect(result).toEqual({ ok: true, skipped: true, reason: 'unchanged' });
        expect(gist.writes).toHaveLength(0);
    });

    test('a silent push runs when something did change', async () => {
        stored.map.toolasha_sync_lastHash = 'h:something-else';
        expect((await syncManager.push({ silent: true })).ok).toBe(true);
        expect(gist.writes).toHaveLength(1);
    });

    test('tells the writer how many chunks to clean up', async () => {
        stored.map.toolasha_sync_chunkCount = 4;
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
        await syncManager.push();
        expect(gist.writes[0].previous).toBe(4);
    });

    test('a device that never synced must confirm before overwriting an existing gist', async () => {
        stored.map.toolasha_sync_gistId = 'rich-gist';
        dialog.answer = null;

        const result = await syncManager.push();
        expect(result).toEqual({ ok: true, skipped: true, reason: 'cancelled' });
        expect(dialog.calls).toBe(1);
        expect(gist.writes).toHaveLength(0);
    });

    test('confirming the overwrite pushes; a silent push never even asks', async () => {
        stored.map.toolasha_sync_gistId = 'rich-gist';

        const silent = await syncManager.push({ silent: true });
        expect(silent).toEqual({ ok: true, skipped: true, reason: 'never-synced' });
        expect(dialog.calls).toBe(0);

        dialog.answer = 'push';
        const result = await syncManager.push();
        expect(result.ok).toBe(true);
        expect(gist.writes).toHaveLength(1);
    });

    test('a rate limit is a warning toast, not a thrown error', async () => {
        gist.writeError = new FakeGistError('rate-limit', 'GitHub is rate-limiting this token.');
        const result = await syncManager.push();
        expect(result).toEqual({ ok: false, reason: 'rate-limit' });
        expect(toasts.at(-1)).toMatchObject({ kind: 'warn' });
    });

    test('being offline fails soft', async () => {
        gist.writeError = new FakeGistError('offline', 'Could not reach GitHub.');
        expect((await syncManager.push()).ok).toBe(false);
        expect(toasts.at(-1).kind).toBe('error');
    });
});

describe('pull', () => {
    const remote = (exportedAt, body = '{"remote":1}') => ({
        manifest: { exportedAt, chunks: 1, hash: `h:${body}`, bytes: body.length },
        payload: body,
    });

    test('says there is nothing to pull when the account has no gist', async () => {
        const result = await syncManager.pull();
        expect(result).toMatchObject({ skipped: true, reason: 'no-gist' });
    });

    test('applies a remote copy newer than what this device last synced', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        gist.read = remote('2026-02-01T00:00:00.000Z');

        const result = await syncManager.pull();

        expect(result.ok).toBe(true);
        expect(payload.applied).toBe('{"remote":1}');
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-02-01T00:00:00.000Z');
        expect(dialog.calls).toBe(0);
    });

    describe('names its phases for the stall ledger', () => {
        /** Every name the pull ran under, with whether it had settled by the end of the pull */
        let phases;
        beforeEach(() => {
            phases = [];
            vi.spyOn(performanceMonitor, 'traceAsync').mockImplementation(async (name, fn) => {
                const entry = { name, settled: false };
                phases.push(entry);
                try {
                    return await fn();
                } finally {
                    entry.settled = true;
                }
            });
        });
        afterEach(() => vi.restoreAllMocks());

        test('a pull that applies records each phase it ran, all closed', async () => {
            stored.map.toolasha_sync_gistId = 'abc';
            stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
            stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
            gist.read = remote('2026-02-01T00:00:00.000Z');

            const result = await syncManager.pull();

            expect(result.ok).toBe(true);
            expect(payload.applied).toBe('{"remote":1}');
            const names = phases.map((entry) => entry.name);
            for (const phase of [
                'download',
                'manifest-check',
                'flush',
                'build-local',
                'hash-local',
                'compare',
                'remember',
            ]) {
                expect(names).toContain(`sync:pull:${phase}`);
            }
            expect(phases.every((entry) => entry.name.startsWith('sync:pull:') && entry.settled)).toBe(true);
        });

        test('a failing download still closes its phase and fails as it did', async () => {
            stored.map.toolasha_sync_gistId = 'abc';
            gist.readError = new Error('network down');

            const result = await syncManager.pull();

            expect(result.ok).toBe(false);
            expect(phases.map((entry) => entry.name)).toEqual(['sync:pull:download']);
            expect(phases[0].settled).toBe(true);
        });
    });

    test('leaves everything alone when the remote is not newer', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-03-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z');

        const result = await syncManager.pull();

        expect(result).toMatchObject({ skipped: true, reason: 'not-newer' });
        expect(payload.applied).toBeUndefined();
    });

    test.each([
        [false, 'Already up to date with GitHub.'],
        [true, 'Nothing new from GitHub; this device has changes the next push will send.'],
    ])('a pull with nothing newer says so truthfully (this device holds more: %s)', async (holdsMore, expected) => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-03-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.addsToRemote = () => holdsMore;

        const result = await syncManager.pull();

        expect(result).toMatchObject({ skipped: true, reason: 'not-newer' });
        expect(toasts.map((toast) => toast.message)).toContain(expected);
    });

    test('a pull with nothing newer but a removal the next push would make says so', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-03-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.addsToRemote = () => false;
        payload.drops = true;

        await syncManager.pull();

        expect(toasts.map((toast) => toast.message)).toContain(
            'Nothing new from GitHub; this device has changes the next push will send.'
        );
    });

    test('a not-newer pull still retries deletes an earlier pull could not land', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-03-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z');

        await syncManager.pull({ silent: true });

        expect(payload.retries).toBe(1);
    });

    test.each([false, true])('detects queued local edits before a pull (silent=%s)', async (silent) => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        // IndexedDB still has the last synced copy; an edited list is waiting
        // for storage's three-second debounce and must count as a local change.
        payload.pendingText = '{"local":2}';

        const result = await syncManager.pull({ silent });

        expect(result).toMatchObject({ skipped: true, reason: silent ? 'conflict' : 'cancelled' });
        expect(payload.applied).toBeUndefined();
        expect(dialog.calls).toBe(silent ? 0 : 1);
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-01-01T00:00:00.000Z');
    });

    test('asks first when both sides moved, and honours "keep this device"', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        dialog.answer = 'push';

        const result = await syncManager.pull();

        expect(dialog.calls).toBe(1);
        expect(payload.applied).toBeUndefined();
        expect(gist.writes).toHaveLength(1);
        expect(result.ok).toBe(true);
    });

    test('dismissing the conflict dialog changes nothing on either side', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        dialog.answer = null;

        const result = await syncManager.pull();

        expect(result).toMatchObject({ skipped: true, reason: 'cancelled' });
        expect(payload.applied).toBeUndefined();
        expect(gist.writes).toHaveLength(0);
    });

    test('choosing the remote copy applies it', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        dialog.answer = 'pull';

        await syncManager.pull();

        expect(payload.applied).toBe('{"remote":1}');
    });

    test('the conflict dialog offers the merge first, and says what can and cannot be combined', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        dialog.answer = null;

        await syncManager.pull();

        expect(dialog.last.choices[0].value).toBe('merge');
        expect(dialog.last.choices.map((choice) => choice.value)).toEqual(['merge', 'pull', 'push', null]);
        expect(dialog.last.message).toContain('combined');
    });

    test('choosing the merge applies the union and pushes it straight back up', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.merged = [{ store: 'settings', key: 'treasureTally_char', label: 'Treasure tally' }];
        dialog.answer = 'merge';

        const result = await syncManager.pull();

        expect(payload.applied).toBe('{"remote":1}');
        // The union only exists here until it is sent up, so the gist gets it
        expect(gist.writes).toHaveLength(1);
        expect(result).toMatchObject({ ok: true, merged: 1, pushedBack: true });
        expect(dialog.calls).toBe(1);
    });

    test('applying the GitHub copy here only does not push anything back', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.merged = [{ store: 'settings', key: 'treasureTally_char', label: 'Treasure tally' }];
        dialog.answer = 'pull';

        const result = await syncManager.pull();

        expect(payload.applied).toBe('{"remote":1}');
        expect(gist.writes).toHaveLength(0);
        expect(result).toMatchObject({ ok: true, merged: 1 });
        expect(result.pushedBack).toBeUndefined();
    });

    test('an unattended pull that merges says how much was combined rather than replaced', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.merged = [
            { store: 'settings', key: 'treasureTally_char', label: 'Treasure tally' },
            { store: 'xpHistory', key: 'xpHistory_char', label: 'Skill XP history' },
        ];

        await syncManager.pull();

        expect(dialog.calls).toBe(0);
        expect(toasts.at(-1).message).toContain('Pull applied: 2 records combined');
    });

    test('a record whose fold threw is named, not folded into the success line', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.merged = [{ store: 'settings', key: 'treasureTally_char', label: 'Treasure tally' }];
        payload.mergeFailed = [{ store: 'xpHistory', key: 'xpHistory_char', label: 'Skill XP history' }];

        await syncManager.pull();

        // The remote copy of that record overwrote this device's, which is the
        // one thing a merging pull exists to avoid — saying "1 record was
        // combined" and nothing else would report it as having worked
        const toast = toasts.at(-1);
        expect(toast.message).toContain('Skill XP history');
        expect(toast.message).toContain('could not be combined');
        expect(toast.kind).toBe('warn');
    });

    test('a first sync on a fresh device applies without asking', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');

        await syncManager.pull();

        expect(dialog.calls).toBe(0);
        expect(payload.applied).toBe('{"remote":1}');
    });

    test('a deleted gist unlinks this device so the next push recreates it', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        gist.readError = new FakeGistError('not-found', 'That gist no longer exists.');

        const result = await syncManager.pull();

        expect(result.reason).toBe('not-found');
        expect(stored.map.toolasha_sync_gistId).toBeNull();
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeNull();
    });

    test('a pull completing after cleanup does not apply to the new character', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        let finishRead;
        gist.readWait = new Promise((resolve) => {
            finishRead = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(gist.readCalls).toBe(1));
        syncManager.cleanup();
        character.id = 'char-B';
        finishRead();

        expect(await oldPull).toMatchObject({ skipped: true, reason: 'superseded' });
        expect(payload.applied).toBeUndefined();
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        expect(toasts).toHaveLength(0);
        character.id = 'char-A';
    });

    test('cleanup during an import leaves the sync stamp unset for a retry', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        let finishApply;
        payload.applyWait = new Promise((resolve) => {
            finishApply = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
        syncManager.cleanup();
        finishApply();

        expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        expect(toasts.at(-1)).toMatchObject({ kind: 'warn', duration: 0 });
        expect(toasts.at(-1).message).toContain('Reload now');
    });

    test.each(['cleanup', 'takeover'])(
        '%s during the final baseline read does not start a stale import',
        async (stop) => {
            stored.map.toolasha_sync_gistId = 'abc';
            stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
            stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
            gist.read = remote('2026-02-01T00:00:00.000Z');
            const { default: storageFake } = await import('../../core/storage.js');
            const originalTryGet = storageFake.tryGet;
            let finishBaseline;
            let reachedBaseline = false;
            const baselineWait = new Promise((resolve) => {
                finishBaseline = resolve;
            });
            const read = vi.spyOn(storageFake, 'tryGet').mockImplementation(async (key, ...args) => {
                if (key === 'toolasha_sync_baseline' && !reachedBaseline) {
                    reachedBaseline = true;
                    await baselineWait;
                }
                return originalTryGet(key, ...args);
            });
            try {
                const oldPull = syncManager.pull();
                await vi.waitFor(() => expect(reachedBaseline).toBe(true));
                if (stop === 'cleanup') {
                    syncManager.cleanup();
                    character.id = 'char-B';
                } else {
                    syncManager.busySince = Date.now() - 6 * 60 * 1000;
                    payload.text = '{"newerLocal":2}';
                    expect(await syncManager.push({ silent: true })).toMatchObject({ ok: true });
                }
                const stampAfterStop = stored.map.toolasha_sync_lastSyncedAt;
                const hashAfterStop = stored.map.toolasha_sync_lastHash;
                finishBaseline();

                expect(await oldPull).toMatchObject({ skipped: true, reason: 'superseded' });
                expect(payload.applyCalls).toBe(0);
                expect(stored.map.toolasha_sync_lastSyncedAt).toBe(stampAfterStop);
                expect(stored.map.toolasha_sync_lastHash).toBe(hashAfterStop);
                expect(toasts.some((toast) => toast.message.includes('Reload now'))).toBe(false);
            } finally {
                finishBaseline();
                read.mockRestore();
                character.id = 'char-A';
            }
        }
    );

    test.each(['held', 'fold-failed', 'incomplete'])(
        'cleanup during an import with %s records but no latch warns to retry',
        async (failure) => {
            stored.map.toolasha_sync_gistId = 'abc';
            gist.read = remote('2026-02-01T00:00:00.000Z');
            payload.latched = 0;
            if (failure === 'held') {
                payload.mergeHeld = [{ store: 'marketplace', key: 'history', label: 'market history' }];
            } else if (failure === 'fold-failed') {
                payload.mergeFailed = [{ store: 'marketplace', key: 'history', label: 'market history' }];
                payload.mergeHeld = payload.mergeFailed;
                payload.complete = false;
                payload.failed = [{ store: 'marketplace', expected: 1, written: 0 }];
            } else {
                payload.complete = false;
                payload.failed = [{ store: 'marketplace', expected: 1, written: 0 }];
            }
            let finishApply;
            payload.applyWait = new Promise((resolve) => {
                finishApply = resolve;
            });

            const oldPull = syncManager.pull();
            await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
            syncManager.cleanup();
            finishApply();

            expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
            expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
            expect(toasts.at(-1)).toMatchObject({ kind: 'warn', duration: 0 });
            if (failure === 'held') {
                // Held records took nothing unguarded: another pull is enough
                expect(toasts.at(-1).message).toContain('Pull again');
                expect(toasts.some((toast) => /reload/i.test(toast.message))).toBe(false);
            } else {
                // A store write that failed or timed out may still land later, unguarded
                expect(toasts.at(-1).message).toContain('Reload and pull again');
            }
        }
    );

    test('cleanup while the pull weighs what it applied leaves the sync stamp unset for a retry', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        let finishHashing;
        payload.hashWait = new Promise((resolve) => {
            finishHashing = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(payload.hashCalls).toBe(1));
        expect(payload.applyCalls).toBe(1);
        syncManager.cleanup();
        finishHashing();

        expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        expect(toasts.at(-1).message).toContain('Reload now');
    });

    test('cleanup during an import that latched nothing does not ask for a reload', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.latched = 0;
        let finishApply;
        payload.applyWait = new Promise((resolve) => {
            finishApply = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
        syncManager.cleanup();
        finishApply();

        expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        expect(toasts.some((toast) => toast.message.includes('Reload now'))).toBe(false);
    });

    test('cleanup during an import that latched something still asks for a reload', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.latched = 1;
        let finishApply;
        payload.applyWait = new Promise((resolve) => {
            finishApply = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
        syncManager.cleanup();
        finishApply();

        expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        expect(toasts.at(-1).message).toContain('Reload now');
    });

    test('the reload log hears of a pull that latched records, by label, and learns it was dismissed', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.latched = 2;
        payload.latchedKeys = [
            { store: 'settings', key: 'someRecord_30404' },
            { store: 'settings', key: 'someRecord_30405' },
            { store: 'settings', key: 'otherRecord' },
        ];

        await syncManager.pull();

        expect(reloadPrompts).toHaveLength(1);
        expect(reloadPrompts[0]).toMatchObject({ source: 'sync-pull', records: ['someRecord', 'otherRecord'] });
        toasts.at(-1).onClose('dismiss');
        expect(reloadPrompts[0].outcome).toBe('dismissed');
    });

    test.each([
        [
            'stores that did write are latched',
            { latched: 1, latchedKeys: [{ store: 'settings', key: 'someRecord_30404' }] },
            'data-changed',
            ['someRecord'],
        ],
        ['nothing was written', { latched: 0, latchedKeys: [] }, 'recovery', []],
    ])('an incomplete pull where %s is logged as %s', async (_name, latch, kind, labels) => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.complete = false;
        payload.failed = [{ store: 'xpHistory', written: 0, expected: 5 }];
        payload.latched = latch.latched;
        payload.latchedKeys = latch.latchedKeys;

        const result = await syncManager.pull();

        expect(result).toMatchObject({ ok: false, reason: 'incomplete-apply' });
        expect(reloadPrompts).toHaveLength(1);
        expect(reloadPrompts[0]).toMatchObject({ source: 'sync-pull', kind });
        expect(reloadPrompts[0].records).toEqual([...labels, 'xpHistory (not written)']);
        toasts.at(-1).onClose('dismiss');
        expect(reloadPrompts[0].outcome).toBe('dismissed');
    });

    test('a pull that latched nothing leaves nothing in the reload log', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.latched = 0;

        await syncManager.pull();

        expect(reloadPrompts).toHaveLength(0);
    });

    test('cleanup during an import that latched something is logged with its records', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.latched = 1;
        payload.latchedKeys = [{ store: 'settings', key: 'someRecord_30404' }];
        let finishApply;
        payload.applyWait = new Promise((resolve) => {
            finishApply = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
        syncManager.cleanup();
        finishApply();
        await oldPull;

        expect(reloadPrompts).toHaveLength(1);
        expect(reloadPrompts[0]).toMatchObject({ source: 'sync-pull', records: ['someRecord'] });
    });

    test('cleanup during an import still guards histories held back from that download', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.mergeHeld = [{ label: 'market history', store: 'marketplace' }];
        let finishApply;
        payload.applyWait = new Promise((resolve) => {
            finishApply = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
        syncManager.cleanup();
        finishApply();

        expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
        expect(stored.map.toolasha_sync_mergeHeld).toMatchObject({
            exportedAt: '2026-02-01T00:00:00.000Z',
            hash: 'h:{"remote":1}',
        });
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        expect(toasts.at(-1).message).toContain('Reload now');
        expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'held-back' });
        expect(gist.writes).toHaveLength(0);
    });

    describe('a stopped pull and the held-back marker a newer operation has moved', () => {
        const newer = { exportedAt: '2026-03-01T00:00:00.000Z', hash: 'h:newer', keys: [] };
        const startHeldPull = async (waitOn) => {
            stored.map.toolasha_sync_gistId = 'abc';
            gist.read = remote('2026-02-01T00:00:00.000Z');
            payload.mergeHeld = [{ store: 'marketplace', key: 'market', label: 'market history' }];
            let finish;
            payload[waitOn] = new Promise((resolve) => {
                finish = resolve;
            });
            return { oldPull: syncManager.pull(), finish: () => finish() };
        };

        test('torn down while weighing, it leaves a newer marker standing', async () => {
            const { oldPull, finish } = await startHeldPull('hashWait');
            await vi.waitFor(() => expect(payload.hashCalls).toBe(1));
            // This pull's marker landed before the weighing; a newer operation then settled on its own
            expect(stored.map.toolasha_sync_mergeHeld.exportedAt).toBe('2026-02-01T00:00:00.000Z');
            syncManager.cleanup();
            stored.map.toolasha_sync_mergeHeld = newer;
            finish();

            expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
            expect(stored.map.toolasha_sync_mergeHeld).toEqual(newer);
        });

        test('torn down while weighing, it does not bring back a marker a newer operation cleared', async () => {
            const { oldPull, finish } = await startHeldPull('hashWait');
            await vi.waitFor(() => expect(payload.hashCalls).toBe(1));
            syncManager.cleanup();
            stored.map.toolasha_sync_mergeHeld = null;
            finish();

            expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
            expect(stored.map.toolasha_sync_mergeHeld).toBeNull();
            expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        });

        test('torn down during the import, it leaves a marker that moved since it started', async () => {
            const { oldPull, finish } = await startHeldPull('applyWait');
            await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
            syncManager.cleanup();
            stored.map.toolasha_sync_mergeHeld = newer;
            finish();

            expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
            expect(stored.map.toolasha_sync_mergeHeld).toEqual(newer);
            expect(toasts.at(-1).message).toContain('Reload now');
        });

        test('torn down during the import, it replaces its own older marker when nothing else moved it', async () => {
            const older = { exportedAt: '2026-01-15T00:00:00.000Z', hash: 'h:older', keys: [] };
            stored.map.toolasha_sync_mergeHeld = older;
            const { oldPull, finish } = await startHeldPull('applyWait');
            await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
            syncManager.cleanup();
            finish();

            expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
            expect(stored.map.toolasha_sync_mergeHeld).toMatchObject({
                exportedAt: '2026-02-01T00:00:00.000Z',
                keys: [{ store: 'marketplace', key: 'market' }],
            });
        });

        describe('a marker overtaken by a later pull', () => {
            const E1 = '2026-02-01T00:00:00.000Z';
            const E2 = '2026-03-01T00:00:00.000Z';
            const overtaken = () => {
                stored.map.toolasha_sync_gistId = 'abc';
                stored.map.toolasha_sync_lastSyncedAt = E2;
                stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
                stored.map.toolasha_sync_mergeHeld = {
                    exportedAt: E1,
                    hash: 'h:{"older":1}',
                    keys: [{ store: 'marketplace', key: 'market' }],
                };
                gist.read = remote(E2);
            };

            test('a pull that finds nothing new clears it, silent or pressed', async () => {
                overtaken();
                expect(await syncManager.pull({ silent: true })).toMatchObject({ skipped: true, reason: 'not-newer' });
                expect(stored.map.toolasha_sync_mergeHeld).toBeNull();

                overtaken();
                expect(await syncManager.pull()).toMatchObject({ skipped: true, reason: 'not-newer' });
                expect(stored.map.toolasha_sync_mergeHeld).toBeNull();
            });

            test('so pushes stop being refused; before that they are held back', async () => {
                overtaken();
                expect(await syncManager.push({ silent: true })).toMatchObject({ ok: false, reason: 'held-back' });
                await syncManager.pull({ silent: true });
                expect(await syncManager.push({ silent: true })).not.toMatchObject({ reason: 'held-back' });
            });

            test('the whole way there: a stopped pull writes it late, and the next pull clears it', async () => {
                const { oldPull, finish } = await startHeldPull('applyWait');
                await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
                syncManager.cleanup();
                // A newer operation pulled and moved the gist on, holding nothing back
                stored.map.toolasha_sync_lastSyncedAt = E2;
                stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
                gist.read = remote(E2);
                finish();
                await oldPull;
                expect(stored.map.toolasha_sync_mergeHeld.exportedAt).toBe(E1);

                payload.mergeHeld = [];
                expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'not-newer' });
                expect(stored.map.toolasha_sync_mergeHeld).toBeNull();
            });

            test('a marker for the stamp this device holds still stands: its download may yet come back', async () => {
                overtaken();
                const own = { ...stored.map.toolasha_sync_mergeHeld, exportedAt: E2 };
                stored.map.toolasha_sync_mergeHeld = own;
                gist.read = remote('2026-01-01T00:00:00.000Z');
                expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'not-newer' });
                expect(stored.map.toolasha_sync_mergeHeld).toEqual(own);
            });
        });

        test('a pull a store failed on keeps its hold, so a push cannot replace what it held back', async () => {
            stored.map.toolasha_sync_gistId = 'abc';
            gist.read = remote('2026-02-01T00:00:00.000Z');
            payload.mergeHeld = [{ store: 'marketplace', key: 'market', label: 'market history' }];
            payload.complete = false;
            payload.failed = [{ store: 'guildHistory' }];

            expect(await syncManager.pull()).toMatchObject({ ok: false, reason: 'incomplete-apply' });
            expect(stored.map.toolasha_sync_mergeHeld).toMatchObject({
                exportedAt: '2026-02-01T00:00:00.000Z',
                keys: [{ store: 'marketplace', key: 'market' }],
            });
            expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
            expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'held-back' });

            // The retry that lands clears it
            payload.complete = true;
            payload.failed = [];
            payload.mergeHeld = [];
            await syncManager.pull();
            expect(payload.applyOptions).toMatchObject({ retryHeld: true });
            expect(stored.map.toolasha_sync_mergeHeld).toBeNull();
        });

        test('a write-time merge failure keeps the retry guard and never advances the completion baseline', async () => {
            stored.map.toolasha_sync_gistId = 'abc';
            const oldBaseline = { previous: 'kept' };
            stored.map.toolasha_sync_baseline = oldBaseline;
            gist.read = remote('2026-02-01T00:00:00.000Z');
            payload.mergeHeld = [{ store: 'marketListings', key: 'record', label: 'market history' }];
            payload.mergeFailed = payload.mergeHeld;
            payload.complete = false;
            payload.failed = [{ store: 'marketListings', expected: 2, written: 0 }];

            expect(await syncManager.pull()).toMatchObject({ ok: false, reason: 'incomplete-apply' });
            expect(stored.map.toolasha_sync_mergeHeld.keys).toEqual([{ store: 'marketListings', key: 'record' }]);
            expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
            expect(stored.map.toolasha_sync_baseline).toEqual(oldBaseline);
            expect(toasts.at(-1)).toMatchObject({ kind: 'error', duration: 0 });
            expect(toasts.at(-1).message).toContain("This device's copies were kept");
            expect(toasts.at(-1).message).not.toContain('took the downloaded copy');
            expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'held-back' });
        });

        test('a pull that held nothing back writes no marker whichever way it stops', async () => {
            stored.map.toolasha_sync_gistId = 'abc';
            gist.read = remote('2026-02-01T00:00:00.000Z');
            let finish;
            payload.applyWait = new Promise((resolve) => {
                finish = resolve;
            });
            const oldPull = syncManager.pull();
            await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
            syncManager.cleanup();
            finish();
            expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
            expect(stored.map.toolasha_sync_mergeHeld).toBeUndefined();
        });
    });

    test('without Web Locks, a switch push cannot upload while a cancelled import is still finishing', async () => {
        // The busy flag is the only same-tab exclusion when the browser has no
        // Web Locks. Cleanup used to clear it, so the next character's switch
        // push could read "no held marker", upload the incomplete local copy
        // over the remote-only records, then erase the marker the import wrote.
        vi.stubGlobal('navigator', {});
        try {
            stored.map.toolasha_sync_gistId = 'abc';
            stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
            stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
            gist.read = remote('2026-02-01T00:00:00.000Z');
            payload.mergeHeld = [{ label: 'market history', store: 'marketplace' }];
            let finishApply;
            payload.applyWait = new Promise((resolve) => {
                finishApply = resolve;
            });
            let finishWrite;
            gist.writeWait = new Promise((resolve) => {
                finishWrite = resolve;
            });

            const oldPull = syncManager.pull();
            await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
            payload.text = '{"local":2}';
            syncManager.cleanup();
            character.id = 'char-B';

            let settled = false;
            const switchPush = (async () => {
                const result = await syncManager.push({ silent: true });
                settled = true;
                return result;
            })();
            // Let the push either stand down or get as far as the gist write,
            // so it is past every held-marker check before the import lands.
            await vi.waitFor(() => expect(settled || gist.writeAttempts > 0).toBe(true));
            finishApply();
            expect(await oldPull).toMatchObject({ ok: false, reason: 'stopped-after-apply' });
            finishWrite();
            await switchPush;

            expect(gist.writes).toHaveLength(0);
            expect(stored.map.toolasha_sync_mergeHeld).toMatchObject({
                exportedAt: '2026-02-01T00:00:00.000Z',
                hash: 'h:{"remote":1}',
            });
            // The cancelled operation released its own lock once it finished
            expect(syncManager.busy).toBe(false);
        } finally {
            vi.unstubAllGlobals();
            character.id = 'char-A';
        }
    });
});

/**
 * What the player is told when sync fails.
 *
 * A failure that only reaches the console is a failure nobody knows about, and
 * one that reaches a toast saying "sync failed" is one nobody can act on. So
 * every toast has to name which half failed, why, and — where the answer is not
 * simply "wait" — what to do next.
 */
describe('failure messages', () => {
    test('names the operation, the reason and the next step', async () => {
        gist.writeError = new FakeGistError('auth', 'GitHub rejected the token.');
        await syncManager.push();

        const toast = toasts.at(-1);
        expect(toast.message).toContain('Sync push failed');
        expect(toast.message).toContain('GitHub rejected the token.');
        expect(toast.message).toContain('Settings → Cross-Device Sync');
        // Something to do about it must not fade before it is read
        expect(toast.duration).toBe(0);
    });

    test.each(['http', 'too-large'])(
        'a lasting %s failure is said once by the automatic pushes, and again after one went up',
        async (kind) => {
            const failure = new FakeGistError(kind, 'It did not work.');
            stored.map.toolasha_sync_gistId = 'abc';
            stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
            let edits = 10;
            const quietPush = async () => {
                payload.text = `{"local":${(edits += 1)}}`;
                return syncManager.push({ silent: true, unattended: true });
            };
            const said = () => toasts.filter((toast) => toast.message.includes('It did not work.')).length;

            gist.writeError = failure;
            for (let tick = 0; tick < 5; tick += 1) expect(await quietPush()).toMatchObject({ reason: kind });
            expect(said()).toBe(1);

            // A pressed push always answers
            await syncManager.push();
            expect(said()).toBe(2);

            gist.writeError = null;
            expect(await quietPush()).toMatchObject({ ok: true });
            gist.writeError = failure;
            await quietPush();
            await quietPush();
            expect(said()).toBe(3);
        }
    );

    test('an outage does not hide a later gist GitHub rejects, and its changing 5xx numbers are one notice', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        let edits = 10;
        const quietPush = async () => {
            payload.text = `{"local":${(edits += 1)}}`;
            return syncManager.push({ silent: true, unattended: true });
        };
        for (const status of [502, 503, 502]) {
            gist.writeError = new FakeGistError('http', `GitHub is having trouble (HTTP ${status}). Try again.`);
            await quietPush();
        }
        expect(toasts).toHaveLength(1);

        gist.writeError = new FakeGistError('http', 'GitHub rejected the gist: validation failed.');
        for (let tick = 0; tick < 3; tick += 1) await quietPush();
        expect(toasts).toHaveLength(2);
        expect(toasts[1].message).toContain('rejected the gist');
    });

    test('a backup that needs a different number of files each time is one notice', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        for (const count of [301, 302, 305]) {
            payload.text = `{"local":${count}}`;
            gist.writeError = new FakeGistError('too-large', `This backup would need ${count} files in the gist.`);
            await syncManager.push({ silent: true, unattended: true });
        }
        expect(toasts).toHaveLength(1);
    });

    test('a token problem is said once by the automatic pushes, and again when it is another one or comes back', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        let edits = 10;
        const quietPush = async () => {
            payload.text = `{"local":${(edits += 1)}}`;
            return syncManager.push({ silent: true, unattended: true });
        };
        const said = () => toasts.map((toast) => toast.message).filter((message) => message.includes('token'));
        const cannotWrite = new FakeGistError('auth', 'GitHub let this token read the sync gist but not write it.');
        const rejected = new FakeGistError('auth', 'GitHub rejected the token.');

        gist.writeError = cannotWrite;
        for (let tick = 0; tick < 3; tick += 1) expect(await quietPush()).toMatchObject({ reason: 'auth' });
        expect(said()).toHaveLength(1);

        // Then revoked: another problem, said once too
        gist.writeError = rejected;
        for (let tick = 0; tick < 3; tick += 1) await quietPush();
        expect(said()).toHaveLength(2);
        expect(said()[1]).toContain('rejected');

        // A pressed Push always says it
        await syncManager.push();
        expect(said()).toHaveLength(3);

        // It works again, then is revoked again
        gist.writeError = null;
        expect(await quietPush()).toMatchObject({ ok: true });
        gist.writeError = rejected;
        await quietPush();
        await quietPush();
        expect(said()).toHaveLength(4);
    });

    test('says pull when it was the pull', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.readError = new FakeGistError('parse', 'The sync gist manifest is corrupt.');
        await syncManager.pull();
        expect(toasts.at(-1).message).toContain('Sync pull failed');
    });

    test('a payload too big says which setting shrinks it', async () => {
        gist.writeError = new FakeGistError('too-large', 'GitHub refused the payload.');
        await syncManager.push();
        expect(toasts.at(-1).message).toContain('Settings only');
    });

    test('adds nothing to a failure that already says when to come back', async () => {
        gist.writeError = new FakeGistError('rate-limit', 'GitHub is rate-limiting this token. Try again after 3pm.');
        await syncManager.push();

        const toast = toasts.at(-1);
        expect(toast.message).toBe('Sync push failed: GitHub is rate-limiting this token. Try again after 3pm.');
        // A limit that lifts on its own may fade on its own
        expect(toast.duration).toBeUndefined();
    });

    test('a bug in this script is still shown, with its message and a next step', async () => {
        gist.writeError = new TypeError('files is not iterable');
        const result = await syncManager.push();

        expect(result.reason).toBe('error');
        expect(toasts.at(-1).message).toContain('files is not iterable');
        expect(toasts.at(-1).kind).toBe('error');
    });

    test('an automatic push still speaks up — silence only covers "nothing to do"', async () => {
        stored.map.toolasha_sync_lastHash = 'h:something-else';
        gist.writeError = new FakeGistError('auth', 'GitHub rejected the token.');
        await syncManager.push({ silent: true });
        expect(toasts.at(-1).message).toContain('Sync push failed');
    });
});

describe('isNewer', () => {
    test('anything beats never having synced', () => {
        expect(isNewer('2026-01-01T00:00:00Z', null)).toBe(true);
    });

    test('an equal timestamp is not newer, so a re-read is not a re-apply', () => {
        expect(isNewer('2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')).toBe(false);
    });

    test('a missing or unparseable remote timestamp never wins', () => {
        expect(isNewer(null, '2026-01-01T00:00:00Z')).toBe(false);
        expect(isNewer('not a date', '2026-01-01T00:00:00Z')).toBe(false);
    });
});

describe('describeStatus', () => {
    test('names the thing that is missing', async () => {
        settings.values.sync_enabled = false;
        expect(await syncManager.describeStatus()).toContain('off');

        settings.values.sync_enabled = true;
        settings.values.sync_token = '';
        expect(await syncManager.describeStatus()).toContain('no GitHub token');
    });

    test('reports the last sync once there has been one', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        expect(await syncManager.describeStatus()).toMatch(/^Last synced /);
    });
});

describe('forgetGist', () => {
    test('clears every stamp that describes the old gist, the push stamp included', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:something';
        stored.map.toolasha_sync_chunkCount = 3;
        stored.map.toolasha_sync_lastPushedAt = '2026-02-01T00:00:00.000Z';

        await syncManager.forgetGist();

        expect(stored.map.toolasha_sync_gistId).toBe(null);
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe(null);
        expect(stored.map.toolasha_sync_lastHash).toBe(null);
        expect(stored.map.toolasha_sync_chunkCount).toBe(0);
        // Left behind, this claims the device has already pushed to whatever gist it
        // links to next — the check that decides whether a first push stops to ask
        expect(stored.map.toolasha_sync_lastPushedAt).toBe(null);
    });

    test('the gist found again after an unlink waits for a pressed exchange before any automatic pull', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:something';
        await syncManager.forgetGist();
        expect(stored.map.toolasha_sync_linkPending).toBe(true);

        // Another device synced meanwhile; this one has local edits and no baseline to weigh them by
        gist.found = 'abc';
        gist.read = {
            manifest: { exportedAt: '2027-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}' },
            payload: '{"remote":1}',
        };
        expect(await syncManager.pull({ silent: true, startup: true })).toMatchObject({ reason: 'link-pending' });
        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'link-pending' });
        expect(payload.applyCalls).toBe(0);
        expect(stored.map.toolasha_sync_gistId).toBe('abc');
        expect(await syncManager.push({ silent: true })).toMatchObject({ reason: 'never-synced' });
        expect(gist.writes).toHaveLength(0);

        // A pressed merge is the first exchange, and ends the hold
        dialog.answer = 'merge';
        expect(await syncManager.push()).toMatchObject({ ok: true });
        expect(stored.map.toolasha_sync_linkPending).toBeNull();
    });

    test('an unlink whose write fails leaves the link whole, baseline and all', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_baseline = { kept: 'hash' };
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { default: storageFake } = await import('../../core/storage.js');
        const put = vi.spyOn(storageFake, 'putAll').mockResolvedValue(0);
        try {
            await syncManager.forgetGist();
        } finally {
            put.mockRestore();
            error.mockRestore();
        }
        expect(stored.map.toolasha_sync_gistId).toBe('abc');
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-02-01T00:00:00.000Z');
        expect(stored.map.toolasha_sync_baseline).toEqual({ kept: 'hash' });
        expect(stored.map.toolasha_sync_linkPending).toBeUndefined();
    });

    test('a gist found gone also holds automatic pulls for the next one found', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        await syncManager._forgetGistNow();
        expect(stored.map.toolasha_sync_linkPending).toBe(true);
        expect(stored.map.toolasha_sync_gistId).toBe(null);
    });
});

describe('passphrase encryption', () => {
    test('a set passphrase uploads ciphertext with the encryption record in the manifest', async () => {
        settings.values.sync_passphrase = 'moo moo';

        const result = await syncManager.push();
        expect(result.ok).toBe(true);

        const write = gist.writes[0];
        expect(write.manifest.encrypted).toMatchObject({ algorithm: 'AES-256-GCM', kdf: 'PBKDF2-SHA-256' });
        // The chunk is ciphertext, not the payload; the hash is still the plaintext's
        expect(write.chunks[0]).not.toContain('local');
        expect(write.manifest.hash).toBe(`h:${payload.text}`);

        // Unwinding the full pipeline — decrypt, then gunzip — returns the payload
        const { decryptBytes } = await import('./sync-crypto.js');
        const { gunzipToText } = await import('./sync-compress.js');
        const opened = await decryptBytes({ ...write.manifest.encrypted, ciphertext: write.chunks[0] }, 'moo moo');
        expect(write.manifest.compressed).toBe('gzip');
        await expect(gunzipToText(opened)).resolves.toBe(payload.text);
    });

    test('no passphrase means no encryption record — the gist is gzip, readable with no secret', async () => {
        const result = await syncManager.push();
        expect(result.ok).toBe(true);

        const write = gist.writes[0];
        expect(write.manifest.encrypted).toBeUndefined();
        expect(write.manifest.compressed).toBe('gzip');

        const { base64ToBytes } = await import('./sync-crypto.js');
        const { gunzipToText } = await import('./sync-compress.js');
        await expect(gunzipToText(base64ToBytes(write.chunks[0]))).resolves.toBe(payload.text);
    });

    test('pulling a compressed unencrypted gist decompresses before applying', async () => {
        const { gzipText } = await import('./sync-compress.js');
        const { bytesToBase64 } = await import('./sync-crypto.js');
        const remote = '{"remote":3}';

        stored.map['toolasha_sync_gistId'] = 'gist-1';
        gist.read = {
            manifest: { exportedAt: '2026-08-05T12:00:00Z', chunks: 1, hash: `h:${remote}`, compressed: 'gzip' },
            payload: bytesToBase64(await gzipText(remote)),
        };

        const result = await syncManager.pull();
        expect(result.ok).toBe(true);
        expect(payload.applied).toBe(remote);
    });

    test('pulling a compressed and encrypted gist unwinds both layers', async () => {
        settings.values.sync_passphrase = 'moo moo';
        const { gzipText } = await import('./sync-compress.js');
        const { encryptBytes } = await import('./sync-crypto.js');
        const remote = '{"remote":4}';
        const sealed = await encryptBytes(await gzipText(remote), 'moo moo');

        stored.map['toolasha_sync_gistId'] = 'gist-1';
        gist.read = {
            manifest: {
                exportedAt: '2026-08-05T12:00:00Z',
                chunks: 1,
                hash: `h:${remote}`,
                compressed: 'gzip',
                encrypted: { iterations: sealed.iterations, salt: sealed.salt, iv: sealed.iv },
            },
            payload: sealed.ciphertext,
        };

        const result = await syncManager.pull();
        expect(result.ok).toBe(true);
        expect(payload.applied).toBe(remote);
    });

    test('pulling an encrypted gist decrypts before applying', async () => {
        settings.values.sync_passphrase = 'moo moo';
        const { encryptText } = await import('./sync-crypto.js');
        const remote = '{"remote":2}';
        const sealed = await encryptText(remote, 'moo moo');

        stored.map['toolasha_sync_gistId'] = 'gist-1';
        gist.read = {
            manifest: {
                exportedAt: '2026-08-05T12:00:00Z',
                chunks: 1,
                hash: `h:${remote}`,
                encrypted: { iterations: sealed.iterations, salt: sealed.salt, iv: sealed.iv },
            },
            payload: sealed.ciphertext,
        };

        const result = await syncManager.pull();
        expect(result.ok).toBe(true);
        expect(payload.applied).toBe(remote);
    });

    test('pulling an encrypted gist without a passphrase fails with the passphrase remedy', async () => {
        stored.map['toolasha_sync_gistId'] = 'gist-1';
        gist.read = {
            manifest: {
                exportedAt: '2026-08-05T12:00:00Z',
                chunks: 1,
                encrypted: { iterations: 1, salt: 'a', iv: 'b' },
            },
            payload: 'zzz',
        };

        const result = await syncManager.pull();
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('passphrase');
        expect(toasts.at(-1).message).toContain('passphrase');
        expect(payload.applied).toBeUndefined();
    });

    test('a wrong passphrase on pull fails cleanly and applies nothing', async () => {
        settings.values.sync_passphrase = 'wrong one';
        const { encryptText } = await import('./sync-crypto.js');
        const sealed = await encryptText('{"remote":2}', 'right one');

        stored.map['toolasha_sync_gistId'] = 'gist-1';
        gist.read = {
            manifest: {
                exportedAt: '2026-08-05T12:00:00Z',
                chunks: 1,
                encrypted: { iterations: sealed.iterations, salt: sealed.salt, iv: sealed.iv },
            },
            payload: sealed.ciphertext,
        };

        const result = await syncManager.pull();
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('passphrase');
        expect(payload.applied).toBeUndefined();
    });
});

describe('the split layout, through the manager', () => {
    /** The device-wide map's change stamps: a stamp here is a layout a player chose */
    const SPLIT_CHOSEN = 'settings_changedAt_script_settingsMap_shared';
    /** The device-wide map: the value a choice stamped there describes */
    const SHARED_MAP = 'script_settingsMap_shared';

    /** A split gist's manifest and part files for a payload, as a read returns them */
    async function splitGist(text, passphrase = '') {
        const { createSplitSource } = await import('./sync-split.js');
        const source = createSplitSource(text, { passphrase });
        const { parts, fields, keys } = await source.plan(null);
        const contents = [];
        for (const part of parts) contents.push(await source.pack(part, keys));
        return {
            manifest: { toolashaSync: 1, exportedAt: '2026-08-05T12:00:00Z', hash: `h:${text}`, ...fields },
            parts: contents,
            payload: null,
        };
    }

    test('with the setting on, a push hands the write a split source and no chunk encoding', async () => {
        settings.values.sync_splitGist = true;
        settings.values.sync_passphrase = 'moo moo';

        const result = await syncManager.push();
        expect(result.ok).toBe(true);
        const write = gist.writes[0];
        expect(Array.isArray(write.chunks)).toBe(false);
        expect(write.chunks.layout).toBe(2);
        expect(write.chunks.encrypted).toBe(true);
        expect(write.manifest).toMatchObject({ chunks: 0, hash: `h:${payload.text}`, bytes: payload.text.length });
        expect(write.manifest.encrypted).toBeUndefined();
        expect(write.manifest.compressed).toBeUndefined();

        // What the source packs opens back into the payload
        const { parts, fields, keys } = await write.chunks.plan(null);
        const contents = [];
        for (const part of parts) contents.push(await write.chunks.pack(part, keys));
        const { unpackSplit } = await import('./sync-split.js');
        await expect(unpackSplit({ ...write.manifest, ...fields }, contents, 'moo moo')).resolves.toBe(payload.text);
    });

    describe('the layout follows the stored device-wide setting, not this tab’s loaded copy', () => {
        const SHARED = 'script_settingsMap_shared';
        const storedSplit = (isTrue) => {
            stored.map[SHARED] = { sync_splitGist: { id: 'sync_splitGist', type: 'checkbox', isTrue } };
        };
        afterEach(() => {
            delete stored.map[SHARED];
            stored.unreadable.delete(SHARED);
        });

        test('switched on in another tab: this tab, still holding off, writes split', async () => {
            settings.values.sync_splitGist = false;
            storedSplit(true);
            expect((await syncManager.push()).ok).toBe(true);
            expect(gist.writes[0].chunks.layout).toBe(2);
        });

        test('switched off in another tab: this tab, still holding on, writes chunks', async () => {
            settings.values.sync_splitGist = true;
            storedSplit(false);
            expect((await syncManager.push()).ok).toBe(true);
            expect(Array.isArray(gist.writes[0].chunks)).toBe(true);
        });

        test('a stored map that cannot be read leaves this tab’s value, never off', async () => {
            settings.values.sync_splitGist = true;
            storedSplit(false);
            stored.unreadable.add(SHARED);
            expect((await syncManager.push()).ok).toBe(true);
            expect(gist.writes[0].chunks.layout).toBe(2);
        });
    });

    describe('a layout nobody chose follows the gist', () => {
        test('left at its default, the write is told to follow the gist', async () => {
            settings.values.sync_splitGist = true;
            expect((await syncManager.push()).ok).toBe(true);
            expect(gist.writes[0].chunks.layout).toBe(2);
            expect(gist.writes[0].options.followGist).toBe(true);
        });

        test('a filled default is not a choice', async () => {
            settings.values.sync_splitGist = true;
            stored.map[SPLIT_CHOSEN] = { sync_splitGist: { at: 0, seq: null, system: true, fill: true } };
            expect((await syncManager.push()).ok).toBe(true);
            expect(gist.writes[0].options.followGist).toBe(true);
        });

        test('stamps that cannot be read count as no choice', async () => {
            settings.values.sync_splitGist = true;
            stored.map[SPLIT_CHOSEN] = { sync_splitGist: { at: 1, seq: null } };
            stored.unreadable.add(SPLIT_CHOSEN);
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            expect((await syncManager.push()).ok).toBe(true);
            warn.mockRestore();
            expect(gist.writes[0].options.followGist).toBe(true);
        });

        test('a chosen layout is written as chosen, on or off', async () => {
            stored.map[SPLIT_CHOSEN] = { sync_splitGist: { at: 1, seq: null } };
            stored.map[SHARED_MAP] = { sync_splitGist: { isTrue: true } };
            expect((await syncManager.push()).ok).toBe(true);
            expect(gist.writes[0].chunks.layout).toBe(2);
            expect(gist.writes[0].options.followGist).toBe(false);
            stored.map[SHARED_MAP] = { sync_splitGist: { isTrue: false } };
            stored.map.toolasha_sync_lastHash = null;
            expect((await syncManager.push()).ok).toBe(true);
            expect(Array.isArray(gist.writes[1].chunks)).toBe(true);
            expect(gist.writes[1].options.followGist).toBe(false);
        });

        test('a choice of off stamped on a character map never pairs with an "on" the device-wide map landed', async () => {
            // Alice chose off on her character; Bob's Reset to defaults then landed "on" device-wide as a fill
            stored.map['settings_changedAt_script_settingsMap'] = { sync_splitGist: { at: 5, seq: null } };
            stored.map[SHARED_MAP] = { sync_splitGist: { isTrue: true } };
            stored.map[SPLIT_CHOSEN] = { sync_splitGist: { at: 0, seq: null, system: true, fill: true } };
            settings.values.sync_splitGist = false;
            expect((await syncManager.push()).ok).toBe(true);
            // Not "chosen on": the write follows the gist, which an existing chunk gist keeps in chunks
            expect(gist.writes[0].options.followGist).toBe(true);
        });

        test('a choice of off made device-wide is chunks with no following, whatever the tab holds', async () => {
            stored.map[SPLIT_CHOSEN] = { sync_splitGist: { at: 5, seq: null } };
            stored.map[SHARED_MAP] = { sync_splitGist: { isTrue: false } };
            settings.values.sync_splitGist = true;
            expect((await syncManager.push()).ok).toBe(true);
            expect(Array.isArray(gist.writes[0].chunks)).toBe(true);
            expect(gist.writes[0].options.followGist).toBe(false);
        });

        test('a gist found in chunks is written in chunks, with the manifest and records of that packing', async () => {
            settings.values.sync_splitGist = true;
            settings.values.sync_passphrase = 'moo moo';
            let refused = false;
            gist.writeHook = (options) => {
                if (options.followGist && !refused) {
                    refused = true;
                    throw new FakeGistError('layout', 'The sync gist is written in the chunks layout.', {
                        layout: 'chunks',
                    });
                }
            };
            expect((await syncManager.push()).ok).toBe(true);
            expect(gist.writes).toHaveLength(1);
            const write = gist.writes[0];
            expect(Array.isArray(write.chunks)).toBe(true);
            // Chunks lock nobody out: written without another check
            expect(write.options.followGist).toBe(false);
            expect(write.manifest).toMatchObject({ chunks: write.chunks.length });
            expect(write.manifest.encrypted).toMatchObject({ v: 1 });
            expect(stored.map.toolasha_sync_chunkCount).toBe(write.chunks.length);
        });

        test('a pull that held records back while the first packing was refused stops the second', async () => {
            settings.values.sync_splitGist = true;
            gist.writeHook = (options) => {
                if (options.followGist) {
                    // Another tab's pull holds records back between the refused write and the repack
                    stored.map.toolasha_sync_mergeHeld = { exportedAt: '2026-02-01T00:00:00.000Z' };
                    throw new FakeGistError('layout', 'The sync gist is written in the chunks layout.', {
                        layout: 'chunks',
                    });
                }
            };
            const outcome = await syncManager.push({ silent: true });
            expect(gist.writes).toHaveLength(0);
            expect(outcome.ok).not.toBe(true);
        });

        test('a gist found split is written split, still following it', async () => {
            settings.values.sync_splitGist = false;
            let refused = false;
            gist.writeHook = (options) => {
                if (options.followGist && !refused) {
                    refused = true;
                    throw new FakeGistError('layout', 'The sync gist is written in the split layout.', {
                        layout: 'split',
                    });
                }
            };
            expect((await syncManager.push()).ok).toBe(true);
            expect(gist.writes[0].chunks.layout).toBe(2);
            expect(gist.writes[0].options.followGist).toBe(true);
            expect(gist.writes[0].manifest.chunks).toBe(0);
        });
    });

    test('with the setting off, a push writes chunks as before', async () => {
        settings.values.sync_splitGist = false;
        const result = await syncManager.push();
        expect(result.ok).toBe(true);
        expect(Array.isArray(gist.writes[0].chunks)).toBe(true);
        expect(gist.writes[0].manifest.chunks).toBe(1);
    });

    test('a pull reads a split gist whatever the setting says, encrypted or not', async () => {
        settings.values.sync_splitGist = false;
        settings.values.sync_passphrase = 'moo moo';
        // Payload shaped, so it is cut into a header and its store
        const remote = '{"formatVersion":1,"stores":{"settings":{"a":1},"history":{"b":2}}}';
        stored.map['toolasha_sync_gistId'] = 'gist-1';
        gist.read = await splitGist(remote, 'moo moo');
        expect(gist.read.manifest.parts).toHaveLength(3);

        const result = await syncManager.pull();
        expect(result.ok).toBe(true);
        expect(payload.applied).toBe(remote);
    });

    test('a split gist whose parts join into a payload its manifest does not describe is refused', async () => {
        const remote = '{"formatVersion":1,"stores":{"settings":{"a":1},"history":{"b":2}}}';
        stored.map['toolasha_sync_gistId'] = 'gist-1';
        const read = await splitGist(remote);
        // Every part is what its entry says; the whole is not what the manifest's hash says
        read.manifest.hash = 'h:{"formatVersion":1,"stores":{"settings":{"a":2}}}';
        gist.read = read;

        const result = await syncManager.pull();
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('parse');
        expect(payload.applied).toBeUndefined();
    });

    test('a split gist sealed with a passphrase this device lacks is refused, nothing applied', async () => {
        const remote = '{"remote":5}';
        stored.map['toolasha_sync_gistId'] = 'gist-1';
        gist.read = await splitGist(remote, 'theirs');

        const result = await syncManager.pull();
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('passphrase');
        expect(payload.applied).toBeUndefined();
    });

    test('a split revision this device cannot open is put back verbatim, in its own layout', async () => {
        settings.values.sync_splitGist = false;
        stored.map.toolasha_sync_gistId = 'abc';
        const revision = await splitGist('{"theirs":1}', 'their secret');
        gist.revisions = { vTheirs: { ...revision, manifest: { ...revision.manifest, basedOn: 'vOld' } } };
        gist.headVersion = 'vMine';

        await syncManager._restoreReplaced('tok', 'abc', 'vTheirs', [], { version: 'vMine' });
        const write = gist.writes.at(-1);
        expect(write.chunks.layout).toBe(2);
        expect(write.chunks.encrypted).toBe(true);
        expect(write.manifest.basedOn).toBeUndefined();
        expect(write.manifest.parts).toBeUndefined();
        const plan = await write.chunks.plan(null);
        expect(plan.fields.parts).toEqual(revision.manifest.parts);
        expect(plan.fields.encrypted).toEqual(revision.manifest.encrypted);
        const packed = [];
        for (const part of plan.parts) packed.push(await write.chunks.pack(part));
        expect(packed).toEqual(revision.parts);
    });

    test('a folded restore on a device that chose split is repacked split', async () => {
        stored.map[SHARED_MAP] = { sync_splitGist: { isTrue: true } };
        stored.map[SPLIT_CHOSEN] = { sync_splitGist: { at: 1, seq: null } };
        stored.map.toolasha_sync_gistId = 'abc';
        const chunkRevision = (text) => ({
            manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z', hash: `h:${text}` },
            payload: text,
        });
        gist.revisions = {
            vOlder: chunkRevision('{"older":1}'),
            vNewest: { ...(await splitGist('{"newest":1}')), server: null },
        };
        gist.headVersion = 'vMine';

        await syncManager._restoreReplaced('tok', 'abc', 'vNewest', ['vOlder'], { version: 'vMine' });
        const write = gist.writes.at(-1);
        expect(write.chunks.layout).toBe(2);
        expect(write.manifest.chunks).toBe(0);
        expect(write.manifest.parts).toBeUndefined();
        expect(write.manifest.layout).toBeUndefined();
        const { parts, fields, keys } = await write.chunks.plan(null);
        const contents = [];
        for (const part of parts) contents.push(await write.chunks.pack(part, keys));
        const { unpackSplit } = await import('./sync-split.js');
        const text = await unpackSplit({ ...write.manifest, ...fields }, contents, '');
        expect(text.length).toBe(write.manifest.bytes);
    });

    test('a folded restore on a device that never chose goes back in chunks when one replaced push was', async () => {
        // On by default, never touched: the older push in chunks may be an older build's, which must read it
        settings.values.sync_splitGist = true;
        stored.map.toolasha_sync_gistId = 'abc';
        gist.revisions = {
            vOlder: {
                manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z', hash: 'h:{"older":1}' },
                payload: '{"older":1}',
            },
            vNewest: { ...(await splitGist('{"newest":1}')), server: null },
        };
        gist.headVersion = 'vMine';

        await syncManager._restoreReplaced('tok', 'abc', 'vNewest', ['vOlder'], { version: 'vMine' });
        const write = gist.writes.at(-1);
        expect(Array.isArray(write.chunks)).toBe(true);
        expect(write.manifest.chunks).toBe(write.chunks.length);
    });

    test('a folded restore on a device that never chose stays split when every replaced push was', async () => {
        settings.values.sync_splitGist = false;
        stored.map.toolasha_sync_gistId = 'abc';
        gist.revisions = {
            vOlder: { ...(await splitGist('{"older":1}')), server: null },
            vNewest: { ...(await splitGist('{"newest":1}')), server: null },
        };
        gist.headVersion = 'vMine';

        await syncManager._restoreReplaced('tok', 'abc', 'vNewest', ['vOlder'], { version: 'vMine' });
        expect(gist.writes.at(-1).chunks.layout).toBe(2);
    });

    test('a split write is held as its plaintext, and read back only with the passphrase it needs', async () => {
        const text = '{"local":1}';
        const { manifest } = await splitGist(text, 'moo moo');
        manifest.bytes = text.length;
        syncManager._holdUpload({ versionFromWrite: true, version: 'vMine', id: 'abc', manifest }, { layout: 2 }, text);
        expect(syncManager.heldUpload).toMatchObject({ text, version: 'vMine' });
        expect(syncManager.heldUpload.chunks).toBeUndefined();
        const known = vi.spyOn(syncManager, '_knownVersion').mockResolvedValue({ version: 'vMine' });
        const head = vi.spyOn(syncManager, '_headIsOwnWrite').mockResolvedValue(true);
        try {
            settings.values.sync_passphrase = 'moo moo';
            expect((await syncManager._heldRemote('tok', 'abc')).payload).toBe(text);
            // Without the passphrase it is refused as a download would be, and let go
            delete settings.values.sync_passphrase;
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            expect(await syncManager._heldRemote('tok', 'abc')).toBeNull();
            warn.mockRestore();
            expect(syncManager.heldUpload).toBeNull();
        } finally {
            known.mockRestore();
            head.mockRestore();
            syncManager._dropHeldUpload();
        }
    });

    test('a split gist whose part does not match its manifest is refused, nothing applied', async () => {
        const remote = '{"remote":6}';
        stored.map['toolasha_sync_gistId'] = 'gist-1';
        const read = await splitGist(remote);
        const { bytesToBase64 } = await import('./sync-crypto.js');
        const { gzipText } = await import('./sync-compress.js');
        read.parts[0] = bytesToBase64(await gzipText('{"remote":7}'));
        gist.read = read;

        const result = await syncManager.pull();
        expect(result.ok).toBe(false);
        expect(result.reason).toBe('parse');
        expect(payload.applied).toBeUndefined();
    });
});

describe('an operation runs under the stored scope, not this tab’s loaded copy', () => {
    const SHARED = 'script_settingsMap_shared';
    const storedScope = (value) => {
        stored.map[SHARED] = { sync_scope: { id: 'sync_scope', type: 'select', value } };
    };
    afterEach(() => {
        delete stored.map[SHARED];
        stored.unreadable.delete(SHARED);
        settings.values.sync_scope = 'settings';
    });
    const newerGist = () => {
        stored.map.toolasha_sync_gistId = 'gist-1';
        gist.read = {
            manifest: { exportedAt: '2027-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}' },
            payload: '{"remote":1}',
        };
    };

    test('stored "everything", tab still on "settings": the push builds and sends the full scope', async () => {
        settings.values.sync_scope = 'settings';
        storedScope('everything');
        expect((await syncManager.push()).ok).toBe(true);
        expect(payload.builtScopes.length).toBeGreaterThan(0);
        expect(new Set(payload.builtScopes)).toEqual(new Set(['everything']));
        expect(gist.writes[0].manifest.scope).toBe('everything');
    });

    test('stored "settings", tab still on "everything": the push builds settings only', async () => {
        settings.values.sync_scope = 'everything';
        storedScope('settings');
        expect((await syncManager.push()).ok).toBe(true);
        expect(new Set(payload.builtScopes)).toEqual(new Set(['settings']));
        expect(gist.writes[0].manifest.scope).toBe('settings');
    });

    test('a pull compares and applies under the stored scope', async () => {
        settings.values.sync_scope = 'settings';
        storedScope('everything');
        newerGist();
        expect((await syncManager.pull()).ok).toBe(true);
        expect(payload.applied).toBe('{"remote":1}');
        expect(payload.builtScopes.length).toBeGreaterThan(0);
        expect(new Set(payload.builtScopes)).toEqual(new Set(['everything']));
    });

    test('a stored map that cannot be read leaves this tab’s scope', async () => {
        settings.values.sync_scope = 'everything';
        storedScope('settings');
        stored.unreadable.add(SHARED);
        expect((await syncManager.push()).ok).toBe(true);
        expect(new Set(payload.builtScopes)).toEqual(new Set(['everything']));
    });

    test('a setting changed mid-operation does not change the scope the operation runs under', async () => {
        settings.values.sync_scope = 'settings';
        storedScope('everything');
        let release;
        payload.buildWait = new Promise((resolve) => {
            release = resolve;
        });
        const pushing = syncManager.push();
        await vi.waitFor(() => expect(storageCalls).toContain('buildPayloadJSON'));
        storedScope('settings');
        settings.values.sync_scope = 'settings';
        payload.buildWait = null;
        release();
        expect((await pushing).ok).toBe(true);
        expect(gist.writes[0].manifest.scope).toBe('everything');
    });
});

describe('the silent startup pull never raises a dialog', () => {
    test('both sides changed in silent mode stands down as a conflict, without asking', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed'; // local content differs
        gist.read = {
            manifest: { exportedAt: '2026-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}' },
            payload: '{"remote":1}',
        };
        dialog.answer = 'pull'; // would apply, if anything dared ask

        const result = await syncManager.pull({ silent: true });
        expect(result).toMatchObject({ skipped: true, reason: 'conflict' });
        expect(dialog.calls).toBe(0);
        expect(payload.applied).toBeUndefined();
    });
});

describe('a character switch', () => {
    test('a re-initialise for a different character starts no push', async () => {
        vi.useFakeTimers();
        settings.values.sync_onSwitch = true;
        character.id = 'char-A';
        const pushes = vi.spyOn(syncManager, 'push').mockResolvedValue({ ok: true });

        try {
            syncManager.cleanup();
            await syncManager.initialize();
            syncManager.cleanup();
            character.id = 'char-B';
            await syncManager.initialize();
            await vi.advanceTimersByTimeAsync(60 * 1000);
            expect(pushes).not.toHaveBeenCalled();
        } finally {
            syncManager.cleanup();
            pushes.mockRestore();
            vi.useRealTimers();
        }
    });
});

describe('what a push actually carries', () => {
    test('the debounce queue is landed before the payload is read', async () => {
        // `storage.set` holds a value for three seconds, and
        // `buildPayloadJSON` reads IndexedDB — so a payload built without
        // flushing first is missing whatever this session recorded in that
        // window. Usually the next interval push corrects it; the handoff
        // push when another device takes the session over exists precisely
        // because there will be no next one, so it would hand over a copy
        // with the last few seconds cut off.
        await syncManager.push();

        expect(storageCalls.indexOf('flushAll')).toBeGreaterThanOrEqual(0);
        // Persisted records hand their pending saves to storage first, or the
        // flush cannot see them. Checked present, not just "earlier": indexOf's
        // -1 for a missing call would sort before anything.
        expect(storageCalls.indexOf('flushPersistedRecords')).toBeGreaterThanOrEqual(0);
        expect(storageCalls.indexOf('flushPersistedRecords')).toBeLessThan(storageCalls.indexOf('flushAll'));
        expect(storageCalls.indexOf('flushAll')).toBeLessThan(storageCalls.indexOf('buildPayloadJSON'));
    });
});

describe('the busy lock survives a takeover', () => {
    test('the wedged operation unlocking does not admit a third alongside the second', async () => {
        let finishWedged;
        const wedged = syncManager._run(
            'push',
            true,
            () =>
                new Promise((resolve) => {
                    finishWedged = () => resolve({ ok: true });
                })
        );
        // What being wedged looks like: an abandoned dialog, or a hung request
        syncManager.busySince = Date.now() - 6 * 60 * 1000;

        let finishTakeover;
        const takeover = syncManager._run(
            'pull',
            true,
            () =>
                new Promise((resolve) => {
                    finishTakeover = () => resolve({ ok: true });
                })
        );

        // The wedged operation finally returns, mid-takeover. Before the
        // ownership token its `finally` set `busy = false` — clearing a lock it
        // no longer held, and admitting a third operation alongside the second.
        finishWedged();
        await wedged;

        expect(await syncManager.pull({ silent: true })).toMatchObject({ ok: false, reason: 'busy' });

        finishTakeover();
        await takeover;
        expect(syncManager.busy).toBe(false);
    });
});

describe('a takeover discards the operation it replaced, not just its lock', () => {
    test('a conflict dialog answered after a takeover neither applies nor overwrites the newer sync', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = {
            manifest: {
                exportedAt: '2026-02-01T00:00:00.000Z',
                chunks: 1,
                hash: 'h:{"remote":1}',
                bytes: '{"remote":1}'.length,
            },
            payload: '{"remote":1}',
        };

        // Both sides moved, so the pull stops to ask — and the answer never
        // comes: this is what an abandoned dialog looks like from inside
        // `_doPull`, which is why a stuck one is called "wedged".
        let resolveDialog;
        dialog.answer = new Promise((resolve) => {
            resolveDialog = resolve;
        });

        const stalePull = syncManager.pull();
        await vi.waitFor(() => expect(dialog.calls).toBe(1));

        // Five minutes pass with nobody at the keyboard. The next sync (an
        // interval push, say) finds `busy` held past BUSY_STUCK_MS and takes
        // it over — the pull above keeps running, it just no longer owns the
        // lock.
        syncManager.busySince = Date.now() - 6 * 60 * 1000;
        const takeoverResult = await syncManager.push({ silent: true });
        expect(takeoverResult).toMatchObject({ ok: true });
        expect(gist.writes).toHaveLength(1);
        const stampAfterTakeover = stored.map.toolasha_sync_lastSyncedAt;
        const hashAfterTakeover = stored.map.toolasha_sync_lastHash;

        // Only now does the player come back and click "Merge" on the dialog
        // they left open. Its decision was made against a database and a
        // gist that the takeover has since replaced.
        resolveDialog('merge');
        const staleResult = await stalePull;

        expect(staleResult).toMatchObject({ ok: true, skipped: true, reason: 'superseded' });
        // Nothing from the stale pull's plan reached storage or the gist:
        // no remote payload applied, no merge pushed on top of the takeover.
        expect(payload.applied).toBeUndefined();
        expect(gist.writes).toHaveLength(1);
        // And it did not stamp the takeover's fresh bookkeeping with its own
        // stale exportedAt/hash, which would make a good sync look unsynced.
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe(stampAfterTakeover);
        expect(stored.map.toolasha_sync_lastHash).toBe(hashAfterTakeover);
    });
});

describe('the cross-tab lock', () => {
    // A hand-rolled Web Locks stand-in, stubbed over whatever the runtime has:
    // CI's Node 20 has no `navigator` global at all, and even where the real
    // lock manager exists, a deterministic fake keeps the test hermetic. Only
    // the semantics `_withCrossTabLock` relies on: ifAvailable, and release on
    // callback settle.
    const heldLocks = new Set();
    beforeEach(() => {
        heldLocks.clear();
        vi.stubGlobal('navigator', {
            locks: {
                async request(name, options, callback) {
                    if (typeof options === 'function') {
                        callback = options;
                        options = {};
                    }
                    if (options?.ifAvailable && heldLocks.has(name)) return callback(null);
                    heldLocks.add(name);
                    try {
                        return await callback({ name });
                    } finally {
                        heldLocks.delete(name);
                    }
                },
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('a silent sync skips while another tab syncs; a manual one asks to retry without racing', async () => {
        let release;
        const held = new Promise((resolve) => (release = resolve));
        const holding = navigator.locks.request('toolasha-sync', () => held);

        const operation = vi.fn(async () => ({ ok: true }));
        expect(await syncManager._run('push', true, operation)).toMatchObject({
            ok: true,
            skipped: true,
            reason: 'another-tab',
        });
        expect(operation).not.toHaveBeenCalled();

        // Somebody clicked Push: it must be told to retry, rather than
        // bypassing the very lock that prevents overlapping gist writes.
        expect(await syncManager._run('push', false, operation)).toMatchObject({
            ok: false,
            reason: 'another-tab',
        });
        expect(operation).not.toHaveBeenCalled();
        expect(toasts.at(-1).message).toContain('another tab');

        release();
        await holding;

        // Lock free again: the silent path runs normally
        expect(await syncManager._run('push', true, operation)).toMatchObject({ ok: true });
        expect(operation).toHaveBeenCalledTimes(1);
    });

    const conflictRemote = () => ({
        manifest: { exportedAt: '2026-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}', bytes: 12 },
        payload: '{"remote":1}',
    });
    const openConflict = () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = conflictRemote();
        let answer;
        dialog.answer = new Promise((resolve) => (answer = resolve));
        return (value) => answer(value);
    };

    test('a conflict dialog left open lets another tab sync while it waits', async () => {
        const answer = openConflict();
        const pressed = syncManager.pull();
        await vi.waitFor(() => expect(dialog.calls).toBe(1));

        // Another tab's interval sync: before the fix the dialog held the lock, and this was refused
        const otherTab = vi.fn(async () => ({ ok: true }));
        await navigator.locks.request('toolasha-sync', { ifAvailable: true }, async (lock) => {
            if (lock) await otherTab();
        });
        expect(otherTab).toHaveBeenCalledTimes(1);

        // Nothing landed meanwhile, so the answer is acted on, under the lock again
        answer('pull');
        expect(await pressed).toMatchObject({ ok: true });
        expect(payload.applied).toBe('{"remote":1}');
        expect(heldLocks.size).toBe(0);
    });

    test('an answer given after another tab synced is not acted on', async () => {
        const answer = openConflict();
        const pressed = syncManager.pull();
        await vi.waitFor(() => expect(dialog.calls).toBe(1));

        // The leader tab pushed while the dialog was open: the shared bookkeeping moved
        await navigator.locks.request('toolasha-sync', { ifAvailable: true }, async (lock) => {
            expect(lock).toBeTruthy();
            stored.map.toolasha_sync_lastSyncedAt = '2026-02-02T00:00:00.000Z';
            stored.map.toolasha_sync_lastHash = 'h:leader-push';
        });

        answer('merge');
        expect(await pressed).toMatchObject({ ok: true, skipped: true, reason: 'superseded' });
        expect(payload.applied).toBeUndefined();
        expect(gist.writes).toHaveLength(0);
        expect(stored.map.toolasha_sync_lastHash).toBe('h:leader-push');
        expect(toasts.at(-1).message).toContain('overtaken');

        // The stand-down is this operation's only: the next press runs normally
        dialog.answer = 'pull';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        expect(await syncManager.pull()).toMatchObject({ ok: true });
        expect(payload.applied).toBe('{"remote":1}');
    });

    test('a pull in another tab that wrote only some stores stands a waiting answer down', async () => {
        const answer = openConflict();
        const pressed = syncManager.pull();
        await vi.waitFor(() => expect(dialog.calls).toBe(1));

        // The other tab's pull failed one store: its success bookkeeping stays put, only the apply marker moves
        await navigator.locks.request('toolasha-sync', { ifAvailable: true }, async (lock) => {
            expect(lock).toBeTruthy();
            stored.map.toolasha_sync_applyEpoch = 'other-tab-partial-pull';
        });

        answer('pull');
        expect(await pressed).toMatchObject({ ok: true, skipped: true, reason: 'superseded' });
        // Applying here would put this tab's older download over what that pull did write
        expect(payload.applied).toBeUndefined();
    });

    test('a takeover of a sync waiting on a dialog does not run alongside another tab', async () => {
        const answer = openConflict();
        const pressed = syncManager.pull();
        await vi.waitFor(() => expect(dialog.calls).toBe(1));

        // Another tab is mid-sync, holding the lock the dialog let go
        let finishOther;
        const other = navigator.locks.request('toolasha-sync', () => new Promise((resolve) => (finishOther = resolve)));
        await vi.waitFor(() => expect(heldLocks.size).toBe(1));

        // This tab's stuck sync is taken over: it must queue behind the other tab, not write beside it
        syncManager.busySince = Date.now() - 6 * 60 * 1000;
        expect(await syncManager.push({ silent: true })).toMatchObject({ skipped: true, reason: 'another-tab' });
        expect(gist.writes).toHaveLength(0);

        finishOther();
        await other;
        answer(null);
        await pressed;
    });

    test('a takeover refused the lock leaves the waiting sync its own answer', async () => {
        const answer = openConflict();
        const pressed = syncManager.pull();
        await vi.waitFor(() => expect(dialog.calls).toBe(1));

        let finishOther;
        const other = navigator.locks.request('toolasha-sync', () => new Promise((resolve) => (finishOther = resolve)));
        await vi.waitFor(() => expect(heldLocks.size).toBe(1));
        syncManager.busySince = Date.now() - 6 * 60 * 1000;
        expect(await syncManager.push({ silent: true })).toMatchObject({ reason: 'another-tab' });

        // The other tab finishes without landing anything; the takeover ran nothing, so the answer still counts
        finishOther();
        await other;
        answer('pull');
        expect(await pressed).toMatchObject({ ok: true });
        expect(payload.applied).toBe('{"remote":1}');
    });

    test('a sync taken over while holding the lock never asks, and keeps the lock the takeover relies on', async () => {
        let openGate;
        const gate = new Promise((resolve) => (openGate = resolve));
        let asked = 'not reached';
        let lockedAtAsk = null;
        const stuck = syncManager._run('push', false, async (opToken) => {
            await gate;
            asked = await syncManager._ask(opToken, { title: 'Stale question', choices: [] });
            lockedAtAsk = heldLocks.size;
            return { ok: true };
        });
        await vi.waitFor(() => expect(heldLocks.size).toBe(1));

        // Past BUSY_STUCK_MS: the takeover runs unlocked, on the strength of the stuck one's lock
        syncManager.busySince = Date.now() - 6 * 60 * 1000;
        let finishTakeover;
        const takeover = syncManager._run(
            'pull',
            true,
            () => new Promise((resolve) => (finishTakeover = () => resolve({ ok: true })))
        );

        // The stuck one wakes and reaches a dialog: it must neither ask nor let the lock go
        openGate();
        await stuck;
        expect(asked).toBeNull();
        expect(dialog.calls).toBe(0);
        expect(lockedAtAsk).toBe(1);

        finishTakeover();
        await takeover;
    });

    test('a takeover that starts while a dialog reads its bookkeeping keeps the lock it runs on', async () => {
        const { default: storageFake } = await import('../../core/storage.js');
        const originalTryGet = storageFake.tryGet;
        let armed = false;
        let reached = false;
        let finishRead;
        const readWait = new Promise((resolve) => (finishRead = resolve));
        const read = vi.spyOn(storageFake, 'tryGet').mockImplementation(async (key, ...args) => {
            if (armed && key === 'toolasha_sync_startNewGist' && !reached) {
                reached = true;
                await readWait;
            }
            return originalTryGet(key, ...args);
        });
        try {
            const stuck = syncManager._run('push', false, async (opToken) => {
                armed = true;
                await syncManager._ask(opToken, { title: 'Stale question', choices: [] });
                return { ok: true };
            });
            await vi.waitFor(() => expect(reached).toBe(true));

            // The takeover starts mid-read: it pins the stuck lease and runs without a lock of its own
            syncManager.busySince = Date.now() - 6 * 60 * 1000;
            let finishTakeover;
            const takeover = syncManager._run(
                'pull',
                true,
                () => new Promise((resolve) => (finishTakeover = () => resolve({ ok: true })))
            );
            finishRead();
            await vi.waitFor(() => expect(finishTakeover).toBeTypeOf('function'));
            await new Promise((resolve) => setTimeout(resolve, 0));

            // Another tab must still be kept out while the takeover runs
            const otherGot = await navigator.locks.request('toolasha-sync', { ifAvailable: true }, (lock) =>
                Boolean(lock)
            );
            expect(otherGot).toBe(false);
            expect(dialog.calls).toBe(0);

            finishTakeover();
            await takeover;
            await stuck;
        } finally {
            read.mockRestore();
        }
    });

    test('a gist linked in another tab while a never-synced push asks stands the push down', async () => {
        stored.map.toolasha_sync_gistId = 'rich-gist';
        let answer;
        dialog.answer = new Promise((resolve) => (answer = resolve));
        const pressed = syncManager.push();
        await vi.waitFor(() => expect(dialog.calls).toBe(1));

        // Another tab's "Use this gist" (`_exclusive`) runs while the dialog has let the lock go
        await navigator.locks.request('toolasha-sync', { ifAvailable: true }, async (lock) => {
            expect(lock).toBeTruthy();
            stored.map.toolasha_sync_gistId = 'chosen-gist';
            stored.map.toolasha_sync_linkPending = true;
        });

        answer('push');
        expect(await pressed).toMatchObject({ skipped: true, reason: 'superseded' });
        expect(gist.writes).toHaveLength(0);
        expect(stored.map.toolasha_sync_gistId).toBe('chosen-gist');
    });

    test('a conflict pulled only for unapplied changes does not call the gist newer', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        stored.map.toolasha_sync_unapplied = { since: '2026-02-01T00:00:00.000Z' };
        gist.read = conflictRemote();
        dialog.answer = null;

        await syncManager.pull();

        expect(dialog.last.title).toBe('Sync conflict');
        expect(dialog.last.message).toContain('changes from another device');
        expect(dialog.last.message).not.toContain('is newer');
    });

    test('a manual sync right after a character switch is told this tab is still busy, not another tab', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = {
            manifest: { exportedAt: '2026-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}', bytes: 12 },
            payload: '{"remote":1}',
        };
        let finishApply;
        payload.applyWait = new Promise((resolve) => {
            finishApply = resolve;
        });

        const oldPull = syncManager.pull();
        await vi.waitFor(() => expect(payload.applyCalls).toBe(1));
        syncManager.cleanup();

        expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'busy' });
        expect(toasts.at(-1).message).toBe('A sync is already running.');
        expect(gist.writes).toHaveLength(0);

        finishApply();
        await oldPull;
        expect(syncManager.busy).toBe(false);
    });
});

describe('a pull that did not apply', () => {
    beforeEach(() => {
        stored.map.toolasha_sync_gistId = 'gist-1';
        gist.read = {
            manifest: { exportedAt: '2027-03-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}' },
            payload: '{"remote":1}',
        };
    });

    test('does not move the sync stamp, so the next pull still sees the remote as newer', async () => {
        payload.complete = false;
        payload.failed = [{ store: 'xpHistory', expected: 40, written: 0 }];

        const result = await syncManager.pull();

        expect(result).toMatchObject({ ok: false, reason: 'incomplete-apply' });
        // Before: the stamp moved anyway, so every later pull answered
        // 'not-newer' and the data never arrived
        expect(stored.map.toolasha_sync_lastSyncedAt).toBeUndefined();
        expect(stored.map.toolasha_sync_lastHash).toBeUndefined();
        expect(toasts.at(-1).kind).toBe('error');
        expect(toasts.at(-1).message).toContain('xpHistory');
    });

    test('marks the apply before writing, so a dialog waiting in another tab sees even a partial pull', async () => {
        payload.complete = false;
        payload.failed = [{ store: 'xpHistory', expected: 40, written: 0 }];
        stored.map.toolasha_sync_applyEpoch = 'earlier';
        let markAtApply;
        Object.defineProperty(payload, 'applyWait', {
            configurable: true,
            get: () => {
                markAtApply = stored.map.toolasha_sync_applyEpoch;
                return undefined;
            },
        });

        try {
            expect(await syncManager.pull()).toMatchObject({ ok: false, reason: 'incomplete-apply' });
        } finally {
            delete payload.applyWait;
        }
        expect(markAtApply).toBeTruthy();
        expect(markAtApply).not.toBe('earlier');
        expect(stored.map.toolasha_sync_applyEpoch).toBe(markAtApply);
    });

    test('a pull that cannot mark the apply writes nothing', async () => {
        stored.failPutAllKey = 'toolasha_sync_applyEpoch';
        expect(await syncManager.pull()).toMatchObject({ ok: false, reason: 'incomplete-apply' });
        expect(payload.applyCalls).toBe(0);
        expect(toasts.at(-1).kind).toBe('error');
    });

    test('a clean apply still records the stamp', async () => {
        const result = await syncManager.pull();

        expect(result.ok).toBe(true);
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2027-03-01T00:00:00.000Z');
    });
});

describe('what a pull remembers as this device’s state', () => {
    test('is the hash of what was applied, not of the raw download', async () => {
        stored.map.toolasha_sync_gistId = 'gist-1';
        gist.read = {
            manifest: { exportedAt: '2027-03-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}' },
            payload: '{"remote":1}',
        };
        // A merging pull rewrites the payload before importing it, so the
        // downloaded text describes something that was never stored
        payload.merged = [{ store: 'xpHistory', key: 'playerXP', label: 'XP' }];
        payload.appliedText = '{"remote":1,"merged":1}';

        await syncManager.pull();

        // Before: 'h:{"remote":1}', which no local rebuild could ever equal —
        // so every silent pull afterwards reported a conflict
        expect(stored.map.toolasha_sync_lastHash).toBe('h:{"remote":1,"merged":1}');
    });
});

describe('the manifest is checked against what came back', () => {
    beforeEach(() => {
        stored.map.toolasha_sync_gistId = 'gist-1';
    });

    test('a payload shorter than the manifest says fails the pull instead of applying', async () => {
        gist.read = {
            manifest: {
                exportedAt: '2027-03-01T00:00:00.000Z',
                chunks: 1,
                bytes: 999,
                hash: 'h:{"remote":1}',
            },
            payload: '{"remote":1}',
        };

        const result = await syncManager.pull();

        expect(result).toMatchObject({ ok: false, reason: 'parse' });
        expect(payload.applied).toBeUndefined();
    });

    test('a payload whose checksum does not match fails the pull', async () => {
        gist.read = {
            manifest: { exportedAt: '2027-03-01T00:00:00.000Z', chunks: 1, hash: 'h:something-else' },
            payload: '{"remote":1}',
        };

        const result = await syncManager.pull();

        expect(result).toMatchObject({ ok: false, reason: 'parse' });
        expect(payload.applied).toBeUndefined();
    });

    test('the older raw-text hash is accepted, because older devices wrote it', async () => {
        gist.read = {
            manifest: { exportedAt: '2027-03-01T00:00:00.000Z', chunks: 1, hash: 'raw:{"remote":1}' },
            payload: '{"remote":1}',
        };

        expect((await syncManager.pull()).ok).toBe(true);
    });

    test('a manifest from before the fields existed still reads', async () => {
        gist.read = {
            manifest: { exportedAt: '2027-03-01T00:00:00.000Z', chunks: 1 },
            payload: '{"remote":1}',
        };

        expect((await syncManager.pull()).ok).toBe(true);
        expect(payload.applied).toBe('{"remote":1}');
    });
});

describe('what a pull says it reconciled', () => {
    const remote = (exportedAt, body = '{"remote":1}') => ({
        manifest: { exportedAt, chunks: 1, hash: `h:${body}`, bytes: body.length },
        payload: body,
    });

    /** A pull with one folded key, one whole write and one held key */
    const oneOfEach = () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.merged = [{ store: 'guildHistory', key: 'trials', label: 'trial records' }];
        payload.mergeHeld = [{ store: 'guildHistory', key: 'chests', label: 'chest tallies' }];
        payload.expected = { guildHistory: 2 };
    };

    test('a pull that only deleted records says how many, not that nothing changed', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.expected = { networthHistory: 0 };
        payload.deleted = { networthHistory: ['a', 'b'] };
        payload.latched = 0;

        await syncManager.pull();

        expect(toasts.at(-1).message).toContain('Pull applied: 2 deleted.');
        expect(lastPullSummary().deleted).toBe(2);
    });

    test('a settled pull that lands an owed delete says how many', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        payload.retryDeletes = ['a'];

        await syncManager.pull();

        expect(toasts.at(-1).message).toContain('1 older record was deleted.');
    });

    test('a pull of its own last push says how many owed deletes it landed', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z', payload.text);
        stored.map.toolasha_sync_lastHash = `h:${payload.text}`;
        payload.retryDeletes = [
            { store: 'networthHistory', key: 'a' },
            { store: 'networthHistory', key: 'b' },
        ];

        await syncManager.pull();

        expect(toasts.at(-1).message).toContain('2 older records were deleted.');
    });

    test('a same-content pull that lands an owed delete says how many', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z', payload.text);
        stored.map.toolasha_sync_lastHash = 'h:{"other":1}';
        payload.addsToRemote = () => false;
        payload.retryDeletes = [{ store: 'networthHistory', key: 'a' }];

        await syncManager.pull();

        expect(toasts.at(-1).message).toBe('Already up to date with GitHub. 1 older record was deleted.');
    });

    test('an apply counts the owed deletes landed just before it', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        gist.read = remote('2026-02-01T00:00:00.000Z', payload.text);
        stored.map.toolasha_sync_lastHash = 'h:{"other":1}';
        payload.addsToRemote = () => false;
        payload.retryDeletes = [{ store: 'networthHistory', key: 'a' }];
        payload.outstandingDeletes = 1;
        payload.expected = { networthHistory: 0 };
        payload.deleted = { networthHistory: ['b'] };

        await syncManager.pull({ silent: true, startup: true });

        expect(lastPullSummary().deleted).toBe(2);
    });

    test('the toast carries one line of counts, and an action that opens the panel', async () => {
        oneOfEach();

        await syncManager.pull();

        const toast = toasts.at(-1);
        expect(toast.message).toContain('Pull applied: 1 record combined, 1 written whole, 1 held back.');
        // The count is in that line, so the held fragment only names the record
        // and says what to do — it must not count them a second time
        expect(toast.message).toContain('The records kept from this device (chest tallies)');
        expect(toast.message).not.toContain('1 could not be read here');
        expect(toast.action.label).toBe('What changed?');
    });

    test('a held-back record remains eligible for a later manual pull of the same gist', async () => {
        oneOfEach();

        await syncManager.pull();
        expect(stored.map.toolasha_sync_mergeHeld).toMatchObject({
            exportedAt: '2026-02-01T00:00:00.000Z',
            hash: 'h:{"remote":1}',
        });

        // The read failure was transient. The gist has not changed, but its
        // held-back key still has never landed on this device.
        payload.mergeHeld = [];
        const result = await syncManager.pull();

        expect(result).toMatchObject({ ok: true, merged: 1 });
        expect(payload.applyCalls).toBe(2);
        expect(stored.map.toolasha_sync_mergeHeld).toBeNull();
    });

    test('the baseline a held pull leaves marks the held record as not applied here', async () => {
        oneOfEach();
        const sep = String.fromCharCode(0);
        payload.hashes = { [`guildHistory${sep}chests`]: 'h-chests', [`guildHistory${sep}trials`]: 'h-trials' };

        await syncManager.pull();

        // Read as settled, the next pull of an unmoved gist would leave the held record out for good
        expect(stored.map.toolasha_sync_baseline).toEqual({
            [`guildHistory${sep}chests`]: { gist: 'h-chests', local: null },
            [`guildHistory${sep}trials`]: 'h-trials',
        });
    });

    test('a retry of held-back records tells the apply so', async () => {
        oneOfEach();
        await syncManager.pull();
        expect(payload.applyOptions).toMatchObject({ retryHeld: false });

        payload.mergeHeld = [];
        await syncManager.pull();

        expect(payload.applyOptions).toMatchObject({ retryHeld: true });
    });

    test('the held-back marker names the held records, and the retry folds only those plainly', async () => {
        oneOfEach();
        await syncManager.pull();
        expect(stored.map.toolasha_sync_mergeHeld.keys).toEqual([{ store: 'guildHistory', key: 'chests' }]);

        payload.mergeHeld = [];
        await syncManager.pull();

        expect(payload.applyOptions).toMatchObject({
            retryHeld: true,
            heldKeys: [{ store: 'guildHistory', key: 'chests' }],
        });
    });

    test('a held-back record cannot be overwritten by a push before retrying the pull', async () => {
        oneOfEach();
        await syncManager.pull();

        const result = await syncManager.push();

        expect(result).toMatchObject({ ok: false, reason: 'held-back' });
        expect(gist.writes).toHaveLength(0);
        expect(toasts.at(-1).message).toContain('Pull again');
    });

    test('the summary is what the panel reads, and a second pull replaces it', async () => {
        oneOfEach();
        await syncManager.pull();
        expect(lastPullSummary()).toMatchObject({ combined: 1, writtenWhole: 1, held: 1, unchanged: null });

        // The first pull remembered the remote's hash; put this device back to
        // "unchanged since the exchange" so the second pull is not a conflict
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        gist.read = remote('2026-03-01T00:00:00.000Z', '{"remote":2}');
        payload.merged = [];
        payload.mergeHeld = [];
        payload.expected = { settings: 4 };

        await syncManager.pull();

        expect(lastPullSummary()).toMatchObject({ combined: 0, writtenWhole: 4, held: 0 });
        expect(lastPullSummary().stores.map((store) => store.store)).toEqual(['settings']);
    });

    test('the summary keeps the apply row counts and times the pull, with numbers only', async () => {
        oneOfEach();
        payload.merged = [
            {
                store: 'guildHistory',
                key: 'trials',
                label: 'trial records',
                counts: { local: 12, pulled: 15, merged: 15 },
            },
        ];

        await syncManager.pull();

        const summary = lastPullSummary();
        expect(summary.stores[0].combinedRecords).toEqual([
            { key: 'trials', label: 'trial records', counts: { local: 12, pulled: 15, merged: 15 } },
        ]);
        // This storage fake has no diagnostics: the stall is unmeasured, the rest of the timing is there
        // (and this test runs without a document, so there is no visibility to note)
        expect(summary.timing).toMatchObject({ visibility: null, stall: { status: 'unmeasured' } });
        expect(summary.timing.durationMs).toBeGreaterThanOrEqual(0);
        expect(summary.timing.endPerf).toBeGreaterThanOrEqual(summary.timing.startPerf);
        for (const value of Object.values(summary.timing)) expect(typeof value).not.toBe('function');
    });

    test('a stall the heartbeat recorded during the pull is kept on the summary', async () => {
        const { default: storageFake } = await import('../../core/storage.js');
        oneOfEach();
        storageFake.diagnostics = () => ({
            lostTime: {
                running: true,
                totalMs: 4000,
                // Ended in the future of this test's clock: the pull's window is whatever performance.now() gave
                windows: [
                    { at: Date.now(), perfAt: performance.now() + 1, lostMs: 100_000, visibilityState: 'hidden' },
                ],
            },
        });
        try {
            await syncManager.pull();
        } finally {
            delete storageFake.diagnostics;
        }

        expect(lastPullSummary().timing.stall).toEqual({ status: 'found', lostMs: 100_000, visibility: 'hidden' });
    });

    test('diagnostics that throw cost the stall line and nothing else', async () => {
        const { default: storageFake } = await import('../../core/storage.js');
        oneOfEach();
        storageFake.diagnostics = () => {
            throw new Error('page was blocked');
        };
        try {
            await syncManager.pull();
        } finally {
            delete storageFake.diagnostics;
        }

        expect(lastPullSummary().stores[0].combined).toBe(1);
        expect(lastPullSummary().timing.stall.status).toBe('unmeasured');
    });

    test('a character switch clears it — the summary belongs to the device, not the character', async () => {
        oneOfEach();
        await syncManager.pull();
        expect(lastPullSummary()).not.toBeNull();

        syncManager.cleanup();
        character.id = 'char-Z';
        await syncManager.initialize();

        expect(lastPullSummary()).toBeNull();
        syncManager.cleanup();
        character.id = 'char-A';
    });
});

describe('the held-back marker outlives a push that was already under way', () => {
    // Another tab (or a browser without Web Locks) can record held-back
    // records while this tab's push is between its first check and the write.
    const held = { exportedAt: '2026-02-01T00:00:00.000Z', hash: 'h:{"remote":1}' };

    beforeEach(() => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:old';
    });

    test('a marker that lands while the payload is built stops the upload', async () => {
        let finishBuild;
        payload.buildWait = new Promise((resolve) => {
            finishBuild = resolve;
        });

        const pushing = syncManager.push();
        await vi.waitFor(() => expect(storageCalls).toContain('buildPayloadJSON'));
        stored.map.toolasha_sync_mergeHeld = held;
        finishBuild();

        expect(await pushing).toMatchObject({ ok: false, reason: 'held-back' });
        expect(gist.writes).toHaveLength(0);
    });

    test("a push's bookkeeping does not erase a marker it did not write", async () => {
        let finishWrite;
        gist.writeWait = new Promise((resolve) => {
            finishWrite = resolve;
        });

        const pushing = syncManager.push();
        await vi.waitFor(() => expect(gist.writeAttempts).toBe(1));
        stored.map.toolasha_sync_mergeHeld = held;
        finishWrite();

        expect(await pushing).toMatchObject({ ok: true });
        expect(stored.map.toolasha_sync_mergeHeld).toEqual(held);
    });
});

describe('the remembered gist version', () => {
    const FILES = { 'toolasha-sync.json': 120, 'toolasha-data-000.json': 900000 };
    const remote = (exportedAt, body = '{"remote":1}') => ({
        manifest: { exportedAt, chunks: 1, hash: `h:${body}`, bytes: body.length },
        payload: body,
    });

    beforeEach(() => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        gist.read = remote('2026-02-01T00:00:00.000Z');
        gist.remoteEtag = 'W/"e1"';
        gist.remoteFiles = FILES;
    });

    test('a 304 pull still retries deletes an earlier pull owes', async () => {
        await syncManager.pull({ silent: true });
        payload.retries = 0;

        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'not-modified' });
        expect(payload.retries).toBe(1);
    });

    test('a silent pull that finds nothing new remembers the version; the next one is a 304', async () => {
        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'not-newer' });
        expect(gist.readOptions[0]).toBeUndefined();
        expect(stored.map.toolasha_sync_gistVersion).toEqual({
            gistId: 'abc',
            etag: 'W/"e1"',
            files: FILES,
            current: true,
            syncSeq: null,
            encrypted: false,
            server: null,
            version: null,
        });

        expect(await syncManager.pull({ silent: true })).toMatchObject({ ok: true, reason: 'not-modified' });
        expect(gist.readOptions[1]).toEqual({ etag: 'W/"e1"' });
        expect(payload.applyCalls).toBe(0);
    });

    test('a gist that moved since is downloaded and applied, and its new version remembered', async () => {
        await syncManager.pull({ silent: true });
        gist.remoteEtag = 'W/"e2"';
        gist.read = remote('2026-03-01T00:00:00.000Z');

        expect(await syncManager.pull({ silent: true })).toMatchObject({ ok: true });
        expect(gist.readOptions[1]).toEqual({ etag: 'W/"e1"' });
        expect(payload.applyCalls).toBe(1);
        expect(stored.map.toolasha_sync_gistVersion).toMatchObject({ etag: 'W/"e2"', current: true });
    });

    test('a manual pull always downloads', async () => {
        stored.map.toolasha_sync_gistVersion = { gistId: 'abc', etag: 'W/"e1"', files: FILES, current: true };
        await syncManager.pull();
        expect(gist.readOptions[0]).toBeUndefined();
    });

    test('held-back records make a silent pull download the version it already has', async () => {
        stored.map.toolasha_sync_gistVersion = { gistId: 'abc', etag: 'W/"e1"', files: FILES, current: true };
        stored.map.toolasha_sync_mergeHeld = { exportedAt: '2026-02-01T00:00:00.000Z', hash: 'h:{"remote":1}' };
        await syncManager.pull({ silent: true });
        expect(gist.readOptions[0]).toBeUndefined();
    });

    test('a silent pull that stood down on a conflict is not current, and asks conditionally next time', async () => {
        gist.read = remote('2026-03-01T00:00:00.000Z');
        payload.text = '{"local":2}';

        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'conflict' });
        expect(stored.map.toolasha_sync_gistVersion).toMatchObject({ etag: 'W/"e1"', current: false });

        // Already weighed: an unchanged gist is a 304, not the whole gist again
        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'not-modified' });
        expect(gist.readOptions[1]).toEqual({ etag: 'W/"e1"' });
        // A startup pull or a pressed one still downloads it
        await syncManager.pull();
        expect(gist.readOptions[2]).toBeUndefined();
    });

    test('a pull that did not apply cleanly claims no version', async () => {
        gist.read = remote('2026-03-01T00:00:00.000Z');
        payload.complete = false;
        payload.failed = [{ store: 'xpHistory', expected: 1, written: 0 }];

        await syncManager.pull({ silent: true });
        expect(stored.map.toolasha_sync_gistVersion).toBeUndefined();
        await syncManager.pull({ silent: true });
        expect(gist.readOptions[1]).toBeUndefined();
    });

    test('a version remembered for another gist is not sent', async () => {
        stored.map.toolasha_sync_gistVersion = { gistId: 'other', etag: 'W/"e1"', files: FILES, current: true };
        await syncManager.pull({ silent: true });
        expect(gist.readOptions[0]).toBeUndefined();
    });

    test('a push hands the remembered listing to the write and remembers the version it produced', async () => {
        const known = { gistId: 'abc', etag: 'W/"e1"', files: FILES, current: true, syncSeq: 3, encrypted: false };
        stored.map.toolasha_sync_gistVersion = known;
        payload.text = '{"local":2}';
        gist.writeEtag = 'W/"e9"';
        gist.writeFiles = { 'toolasha-sync.json': 130, 'toolasha-data-000.json': 11 };

        expect(await syncManager.push()).toMatchObject({ ok: true });
        expect(gist.writes[0].known).toEqual(known);
        expect(stored.map.toolasha_sync_gistVersion).toEqual({
            gistId: 'abc',
            etag: 'W/"e9"',
            files: gist.writeFiles,
            current: true,
            syncSeq: 1,
            encrypted: false,
            server: 'live',
            version: null,
        });
    });

    test('a version this device only saw is not handed over, so the write reads the gist counter', async () => {
        // A silent pull stood down on it: the gist there may be further along
        // than this device, and a 304 against it would hide by how much
        stored.map.toolasha_sync_gistVersion = { gistId: 'abc', etag: 'W/"e1"', files: FILES, current: false };
        payload.text = '{"local":2}';

        expect(await syncManager.push()).toMatchObject({ ok: true });
        expect(gist.writes[0].known).toBeNull();
    });

    test('a push remembers the counter the write actually put in the manifest', async () => {
        stored.map.toolasha_sync_lastSyncedSeq = 5;
        payload.text = '{"local":2}';
        gist.writeSeq = 8;

        expect(await syncManager.push()).toMatchObject({ ok: true });
        expect(gist.writes[0].manifest.syncSeq).toBe(6);
        // Remembering 6 would leave this device reading its own push, at 8, as
        // newer than itself — and every later push of its own a step behind
        expect(stored.map.toolasha_sync_lastSyncedSeq).toBe(8);
    });

    test('an unattended push is refused the plaintext write; a pressed one is asked first', async () => {
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        payload.text = '{"local":2}';
        await syncManager.push({ silent: true, unattended: true });
        payload.text = '{"local":3}';
        await syncManager.push();

        expect(gist.writes.map((write) => write.options.unattended)).toEqual([true, false]);
        expect(gist.writes[0].options.confirmPlaintext).toBeNull();
        expect(typeof gist.writes[1].options.confirmPlaintext).toBe('function');
        // A silent push is not by that alone an unattended one
        payload.text = '{"local":4}';
        await syncManager.push({ silent: true });
        expect(gist.writes[2].options.unattended).toBe(false);
    });

    test('the plaintext question says what it does, and only an explicit yes goes ahead', async () => {
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        payload.text = '{"local":2}';
        await syncManager.push();
        const confirm = gist.writes[0].options.confirmPlaintext;

        // Asked as the push that owns the sync, since a superseded one never asks (see `_ask`)
        syncManager.busy = syncManager._busySeq;
        dialog.answer = null;
        expect(await confirm()).toBe(false);
        expect(dialog.last.message).toMatch(/removes the encryption for every device/);
        syncManager.busy = false;
    });

    test('a pressed push the player declines over an encrypted gist writes nothing and records nothing', async () => {
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        payload.text = '{"local":2}';
        gist.writeError = new FakeGistError('cancelled', 'cancelled');

        expect(await syncManager.push()).toEqual({ ok: true, skipped: true, reason: 'cancelled' });
        expect(stored.map.toolasha_sync_lastHash).toBe('h:{"local":1}');
    });

    test('a remembered version from before it carried counter and encryption is not handed to the write', async () => {
        stored.map.toolasha_sync_gistVersion = { gistId: 'abc', etag: 'W/"e1"', files: FILES, current: true };
        payload.text = '{"local":2}';

        await syncManager.push({ silent: true, unattended: true });
        expect(gist.writes[0].known).toBeNull();
    });

    test('an unattended push that could not list the gist skips quietly', async () => {
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        payload.text = '{"local":2}';
        gist.writeError = new FakeGistError('unlisted', 'could not list');

        expect(await syncManager.push({ silent: true, unattended: true })).toEqual({ ok: false, reason: 'unlisted' });
        expect(toasts).toHaveLength(0);
    });

    test('an unattended push refused for keeping encryption stays quiet; a pressed one is told', async () => {
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        payload.text = '{"local":2}';
        gist.writeError = new FakeGistError('passphrase', 'encrypted gist');

        expect(await syncManager.push({ silent: true, unattended: true })).toEqual({ ok: false, reason: 'passphrase' });
        expect(toasts).toHaveLength(0);
        expect(stored.map.toolasha_sync_lastHash).toBe('h:{"local":1}');

        expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'passphrase' });
        expect(toasts).toHaveLength(1);
    });

    test('a pressed push whose listing failed says so, records nothing, and is not swallowed', async () => {
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        payload.text = '{"local":2}';
        gist.writeError = new FakeGistError(
            'unlisted',
            "Couldn't read the gist's current state, so nothing was pushed. Try again."
        );

        expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'unlisted' });
        expect(toasts.at(-1).message).toMatch(/Couldn't read the gist's current state/);
        expect(stored.map.toolasha_sync_lastHash).toBe('h:{"local":1}');
    });

    test('"Keep this device and push" with a failed listing writes nothing and leaves the pull unsettled', async () => {
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = {
            manifest: { exportedAt: '2026-04-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}' },
            payload: '{"remote":1}',
        };
        dialog.answer = 'push';
        gist.writeError = new FakeGistError(
            'unlisted',
            "Couldn't read the gist's current state, so nothing was pushed. Try again."
        );

        expect(await syncManager.pull()).toMatchObject({ ok: false, reason: 'unlisted' });
        expect(gist.writes).toHaveLength(0);
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-01-01T00:00:00.000Z');
    });

    test('a write that reports no ETag leaves no version behind', async () => {
        stored.map.toolasha_sync_gistVersion = { gistId: 'abc', etag: 'W/"e1"', files: FILES, current: true };
        payload.text = '{"local":2}';

        await syncManager.push();
        expect(stored.map.toolasha_sync_gistVersion).toBeNull();
    });

    test('forgetting the gist forgets its version', async () => {
        stored.map.toolasha_sync_gistVersion = { gistId: 'abc', etag: 'W/"e1"', files: FILES, current: true };
        await syncManager.forgetGist();
        expect(stored.map.toolasha_sync_gistVersion).toBeNull();
    });
});

describe('one tab runs the automatic schedule', () => {
    /**
     * A Web Locks stand-in shared by several simulated tabs: queued requests,
     * `ifAvailable`, abort while queued, and `kill(tab)` for a tab that closes
     * with a lock held — which the browser releases without the callback ever
     * settling.
     */
    function createLockBroker() {
        const held = new Map(); // name -> { tab, release }
        const queues = new Map(); // name -> [{ tab, grant }]
        const queueOf = (name) => {
            if (!queues.has(name)) queues.set(name, []);
            return queues.get(name);
        };
        const handOn = (name) => {
            held.delete(name);
            queueOf(name).shift()?.grant();
        };
        const viewFor = (tab) => ({
            async request(name, options, callback) {
                if (typeof options === 'function') {
                    callback = options;
                    options = {};
                }
                if (held.has(name)) {
                    if (options?.ifAvailable) return callback(null);
                    await new Promise((resolve, reject) => {
                        const entry = { tab, grant: resolve };
                        queueOf(name).push(entry);
                        options?.signal?.addEventListener('abort', () => {
                            const queue = queueOf(name);
                            const index = queue.indexOf(entry);
                            if (index !== -1) queue.splice(index, 1);
                            reject(new DOMException('Aborted', 'AbortError'));
                        });
                    });
                }
                let released = false;
                const release = () => {
                    if (released) return;
                    released = true;
                    handOn(name);
                };
                held.set(name, { tab, release });
                try {
                    return await callback({ name });
                } finally {
                    release();
                }
            },
        });
        return {
            viewFor,
            holder: (name) => held.get(name)?.tab ?? null,
            kill(tab) {
                for (const queue of queues.values()) {
                    for (let index = queue.length - 1; index >= 0; index -= 1) {
                        if (queue[index].tab === tab) queue.splice(index, 1);
                    }
                }
                for (const entry of [...held.values()]) if (entry.tab === tab) entry.release();
            },
        };
    }

    let broker;
    let tabs;

    /**
     * A tab with its own manager; push and pull are counted, not run.
     * @param {string} name - Tab name, for the broker
     * @param {Object|null} [locks] - Its `navigator.locks`, or null for none
     * @returns {Promise<Object>} The tab's manager
     */
    async function openTab(name, locks = broker.viewFor(name)) {
        vi.stubGlobal('navigator', locks ? { locks } : {});
        const manager = new SyncManager();
        manager.push = vi.fn(async () => ({ ok: true }));
        manager.pull = vi.fn(async () => ({ ok: true }));
        await manager.initialize();
        await vi.advanceTimersByTimeAsync(0);
        tabs.push(manager);
        return manager;
    }

    const HOUR = 60 * 60 * 1000;

    beforeEach(() => {
        vi.useFakeTimers();
        settings.values.sync_auto = true;
        broker = createLockBroker();
        tabs = [];
    });

    afterEach(() => {
        for (const tab of tabs) tab.cleanup();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    test('only the leader runs the repeating schedule; every tab makes its startup pulls', async () => {
        const first = await openTab('A');
        const second = await openTab('B');

        await vi.advanceTimersByTimeAsync(HOUR);

        expect(first.isLeader).toBe(true);
        expect(second.isLeader).toBe(false);
        expect(first.push).toHaveBeenCalledTimes(4);
        expect(first.pull.mock.calls.length).toBeGreaterThan(3);
        expect(second.push).not.toHaveBeenCalled();
        // A tab opened on a character another device just handed off collects it now, not at the
        // leader's next interval: its three startup pulls, and nothing after them
        expect(second.pull).toHaveBeenCalledTimes(3);
    });

    test('cleanup releases leadership, and a queued tab takes the schedule over', async () => {
        const first = await openTab('A');
        const second = await openTab('B');
        expect(broker.holder('toolasha-sync-leader')).toBe('A');

        first.cleanup();
        await vi.advanceTimersByTimeAsync(0);

        expect(first.isLeader).toBe(false);
        expect(broker.holder('toolasha-sync-leader')).toBe('B');
        expect(second.isLeader).toBe(true);

        await vi.advanceTimersByTimeAsync(HOUR);
        expect(first.push).not.toHaveBeenCalled();
        expect(second.push).toHaveBeenCalledTimes(4);
    });

    test('a cleaned-up tab that was still queued never becomes leader', async () => {
        const first = await openTab('A');
        const second = await openTab('B');
        second.cleanup();
        first.cleanup();
        await vi.advanceTimersByTimeAsync(HOUR);

        expect(broker.holder('toolasha-sync-leader')).toBeNull();
        expect(second.isLeader).toBe(false);
        expect(second.push).not.toHaveBeenCalled();
    });

    test('a waiting tab takes over when the leader tab dies', async () => {
        const first = await openTab('A');
        const second = await openTab('B');

        // The tab closes: its timers die with it and the browser frees its lock
        first.timers.clearAll();
        broker.kill('A');
        await vi.advanceTimersByTimeAsync(0);

        expect(second.isLeader).toBe(true);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(second.push).toHaveBeenCalledTimes(4);
    });

    test('without Web Locks every tab schedules, as before', async () => {
        const first = await openTab('A', null);
        const second = await openTab('B', null);

        await vi.advanceTimersByTimeAsync(HOUR);

        expect(first.push).toHaveBeenCalledTimes(4);
        expect(second.push).toHaveBeenCalledTimes(4);
    });

    test('a lock manager that refuses the request still leaves the tab its own schedule', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const refusing = {
            request: () => Promise.reject(Object.assign(new Error('denied'), { name: 'SecurityError' })),
        };
        const tab = await openTab('A', refusing);

        await vi.advanceTimersByTimeAsync(HOUR);

        expect(tab.isLeader).toBe(true);
        expect(tab.push).toHaveBeenCalledTimes(4);
        warn.mockRestore();
    });

    test('a lock manager that throws on the request still leaves the tab its own schedule', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const throwing = {
            request: () => {
                throw new TypeError('bad options');
            },
        };
        const tab = await openTab('A', throwing);

        await vi.advanceTimersByTimeAsync(HOUR);

        expect(tab.push).toHaveBeenCalledTimes(4);
        warn.mockRestore();
    });

    test('four tabs make as many automatic pushes and pulls per hour as one', async () => {
        const solo = await openTab('solo');
        await vi.advanceTimersByTimeAsync(HOUR);
        const oneTab = { push: solo.push.mock.calls.length, pull: solo.pull.mock.calls.length };
        solo.cleanup();
        tabs = [];
        broker = createLockBroker();

        for (const name of ['A', 'B', 'C', 'D']) await openTab(name);
        await vi.advanceTimersByTimeAsync(HOUR);

        const total = (field) => tabs.reduce((sum, tab) => sum + tab[field].mock.calls.length, 0);
        expect(oneTab).toEqual({ push: 4, pull: 7 });
        expect(total('push')).toBe(oneTab.push);
        // The repeating pulls are the leader's alone; each extra tab adds only its three startup pulls
        expect(total('pull')).toBe(oneTab.pull + 3 * 3);
    });
});

describe('automatic pushes merge into the upload, never into this device', () => {
    const remotePayload = '{"remote":1}';
    const remoteAt = '2026-03-01T00:00:00.000Z';

    beforeEach(() => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastSyncedSeq = 4;
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        payload.text = '{"local":2}';
        gist.read = {
            // As a current build writes it: the version it was decided against beside the counter
            manifest: { exportedAt: remoteAt, chunks: 1, syncSeq: 6, hash: `h:${remotePayload}`, basedOn: 'v-base' },
            payload: remotePayload,
        };
    });

    /** The fake write raises "behind" the way the real one does, for a gist ahead of the caller */
    const gistAhead = () => {
        gist.writeHook = (options) => {
            if (options?.isAhead?.({ exportedAt: remoteAt, syncSeq: 6, fresh: true })) {
                throw new FakeGistError('behind', 'ahead');
            }
        };
    };

    test('a gist that moved past this device is merged into the upload; nothing is applied here', async () => {
        gistAhead();
        const result = await syncManager.push({ silent: true, unattended: true });

        expect(result.ok).toBe(true);
        expect(payload.applyCalls).toBe(0);
        expect(payload.uploadMerges).toBe(1);
        expect(gist.writes.at(-1).manifest.hash).toBe(`h:${remotePayload}+{"local":2}`);
        // This device's own data is what "unchanged" is measured against
        expect(stored.map.toolasha_sync_lastHash).toBe('h:{"local":2}');
        // The baseline is this device's values, and the gist holds news for it
        // Both halves of a merged exchange: what went up, and what this device holds
        expect(stored.map.toolasha_sync_baseline).toEqual({
            uploaded: '{"remote":1}+{"local":2}',
            local: '{"local":2}',
        });
        expect(stored.map.toolasha_sync_unapplied).toBeTruthy();
        expect(toasts).toHaveLength(0);
    });

    test('the counter and the note that the gist holds news for this device land in one write', async () => {
        gistAhead();
        await syncManager.push({ silent: true, unattended: true });

        const withCounter = stored.putAlls.filter((keys) => keys.includes('toolasha_sync_lastSyncedSeq'));
        expect(withCounter).toHaveLength(1);
        expect(withCounter[0]).toEqual(
            expect.arrayContaining(['toolasha_sync_unapplied', 'toolasha_sync_baseline', 'toolasha_sync_lastHash'])
        );
    });

    test('a pull lands its counter, baseline and cleared note in one write', async () => {
        stored.map.toolasha_sync_unapplied = { since: remoteAt };
        stored.map.toolasha_sync_lastHash = 'h:{"local":2}';
        await syncManager.pull({ silent: true, startup: true });

        const withCounter = stored.putAlls.filter((keys) => keys.includes('toolasha_sync_lastSyncedSeq'));
        expect(withCounter).toHaveLength(1);
        expect(withCounter[0]).toEqual(expect.arrayContaining(['toolasha_sync_unapplied', 'toolasha_sync_baseline']));
    });

    test('a merge that adds nothing to the gist sends nothing, and still notes the gist is ahead', async () => {
        gistAhead();
        payload.addsToRemote = () => false;

        const result = await syncManager.push({ silent: true, unattended: true });

        expect(result).toMatchObject({ skipped: true, reason: 'gist-has-it' });
        expect(gist.writes).toHaveLength(0);
        expect(stored.map.toolasha_sync_unapplied).toBeTruthy();
        expect((await syncManager.push({ silent: true, unattended: true })).reason).toBe('unchanged');
    });

    test('while the gist holds news for this device, every automatic push merges, downloading it once', async () => {
        stored.map.toolasha_sync_unapplied = { since: remoteAt };
        stored.map.toolasha_sync_lastSyncedSeq = 6;
        gist.remoteEtag = 'W/"r1"';
        gist.remoteFiles = { 'toolasha-sync.json': 1 };

        await syncManager.push({ silent: true, unattended: true });

        expect(payload.uploadMerges).toBe(1);
        // Straight to the merge: no doomed write first, one download
        expect(gist.writeAttempts).toBe(1);
        expect(gist.readCalls).toBe(1);
        // The write lists against the version the merge downloaded, so an
        // unchanged gist is a 304 rather than a third download
        expect(gist.writes[0].known).toMatchObject({ etag: 'W/"r1"' });
    });

    test('after a merge that adds nothing, the next interval pull is a 304, not the whole gist', async () => {
        gistAhead();
        payload.addsToRemote = () => false;
        gist.remoteEtag = 'W/"r1"';
        gist.remoteFiles = { 'toolasha-sync.json': 1 };

        expect((await syncManager.push({ silent: true, unattended: true })).reason).toBe('gist-has-it');
        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'not-modified' });
        expect(gist.readOptions.at(-1)).toEqual({ etag: 'W/"r1"' });
    });

    test('a missing passphrase toasts once from the unattended pulls, and again after one worked', async () => {
        const failure = new FakeGistError('passphrase', 'This gist is encrypted.');
        gist.readError = failure;
        for (let tick = 0; tick < 3; tick += 1) await syncManager.pull({ silent: true });
        expect(toasts).toHaveLength(1);

        gist.readError = null;
        expect(await syncManager.pull({ silent: true })).toMatchObject({ ok: true });
        const before = toasts.length;
        gist.readError = failure;
        for (let tick = 0; tick < 3; tick += 1) await syncManager.pull({ silent: true });
        expect(toasts).toHaveLength(before + 1);
    });

    test('a wrong passphrase is said after a missing one, and a changed one starts afresh', async () => {
        syncManager.initialize();
        try {
            gist.readError = new FakeGistError('passphrase', 'No sync passphrase is set on this device.');
            for (let tick = 0; tick < 3; tick += 1) await syncManager.pull({ silent: true });
            expect(toasts).toHaveLength(1);

            // Another problem is said even where the change was not heard (a pull brought the passphrase)
            const wrong = new FakeGistError('passphrase', 'The passphrase here does not match.');
            gist.readError = wrong;
            for (let tick = 0; tick < 3; tick += 1) await syncManager.pull({ silent: true });
            expect(toasts).toHaveLength(2);
            expect(toasts[1].message).toContain('does not match');

            // Typed again, still wrong: the player hears that this one does not work either
            for (const callback of settings.listeners.sync_passphrase) await callback();
            for (let tick = 0; tick < 3; tick += 1) await syncManager.pull({ silent: true });
            expect(toasts).toHaveLength(3);
        } finally {
            syncManager.cleanup();
        }
    });

    test('a push that found the gist held everything lets the next failed pull be said', async () => {
        gist.readError = new FakeGistError('passphrase', 'This gist is encrypted.');
        for (let tick = 0; tick < 2; tick += 1) await syncManager.pull({ silent: true });
        expect(toasts).toHaveLength(1);

        const failure = gist.readError;
        gist.readError = null;
        gistAhead();
        payload.addsToRemote = () => false;
        expect((await syncManager.push({ silent: true, unattended: true })).reason).toBe('gist-has-it');

        gist.readError = failure;
        for (let tick = 0; tick < 2; tick += 1) await syncManager.pull({ silent: true });
        expect(toasts).toHaveLength(2);
    });

    test('a gist the merge cannot read holds automatic pushes quietly, logging the cause once', async () => {
        gistAhead();
        gist.readError = new FakeGistError('parse', 'The sync gist is corrupted.');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            for (let tick = 0; tick < 3; tick += 1) {
                payload.text = `{"local":${tick + 3}}`;
                expect(await syncManager.push({ silent: true, unattended: true })).toEqual({
                    ok: false,
                    reason: 'parse',
                });
            }
            expect(toasts).toHaveLength(0);
            expect(warn.mock.calls.filter(([line]) => String(line).includes('Automatic pushes are held'))).toHaveLength(
                1
            );
        } finally {
            warn.mockRestore();
        }
    });

    test('a corrupt gist toasts once from the unattended pulls, not every interval; a pressed pull still says so', async () => {
        gist.readError = new FakeGistError('parse', 'The sync gist is corrupted.');
        for (let tick = 0; tick < 3; tick += 1) await syncManager.pull({ silent: true });
        expect(toasts).toHaveLength(1);
        expect(toasts[0].duration).toBe(0);

        await syncManager.pull();
        expect(toasts).toHaveLength(2);
    });

    describe('a gist whose manifest gives no order', () => {
        const unordered = { exportedAt: null, syncSeq: null, unordered: true, fresh: true };
        const FILES = { 'toolasha-sync.json': 1 };
        /** The write's ahead check, as an automatic push hands it over */
        const aheadCheck = async () => {
            let check = null;
            gist.writeHook = (options) => {
                check = options?.isAhead;
            };
            await syncManager.push({ silent: true, unattended: true });
            return check;
        };

        test('that changed since this device last saw it is ahead: the push merges instead of writing', async () => {
            stored.map.toolasha_sync_gistVersion = {
                gistId: 'abc',
                etag: 'W/"e1"',
                files: FILES,
                current: true,
                version: 'v1',
            };
            const check = await aheadCheck();
            expect(check({ ...unordered, version: 'v2', etag: 'W/"e2"' })).toBe(true);
            // No version on either side: the ETag decides
            expect(check({ ...unordered, version: null, etag: 'W/"e2"' })).toBe(true);
        });

        test('with no record of what this device saw, it may have moved, so it is ahead', async () => {
            const check = await aheadCheck();
            expect(check({ ...unordered, version: 'v2', etag: 'W/"e2"' })).toBe(true);
        });

        test('that is the version this device already saw is not ahead', async () => {
            stored.map.toolasha_sync_gistVersion = {
                gistId: 'abc',
                etag: 'W/"e1"',
                files: FILES,
                current: false,
                version: 'v1',
            };
            const check = await aheadCheck();
            expect(check({ ...unordered, version: 'v1', etag: 'W/"other"' })).toBe(false);
            expect(check({ ...unordered, version: null, etag: 'W/"e1"' })).toBe(false);
        });

        test('a gist this sync never wrote, or one with a readable order, is decided as before', async () => {
            const check = await aheadCheck();
            expect(check({ exportedAt: null, syncSeq: null, unordered: false, fresh: true, version: 'v9' })).toBe(
                false
            );
        });

        // E27: a gist that moved with a counter below this device's holds a push an older build wrote
        test('one that moved since this device looked, to a lower counter, is ahead; one that did not is not', async () => {
            const lower = { exportedAt: null, syncSeq: 3, unordered: false, fresh: true };
            // No record of what this device saw: it may have moved, so it is merged first
            expect((await aheadCheck())({ ...lower, version: 'v9' })).toBe(true);
            stored.map.toolasha_sync_gistVersion = {
                gistId: 'abc',
                etag: 'W/"e1"',
                files: FILES,
                current: true,
                version: 'v1',
            };
            // Something new to send, so the second push builds and writes too
            payload.text = '{"local":3}';
            const own = stored.map.toolasha_sync_lastSyncedSeq;
            expect(own).toBeGreaterThan(3);
            const check = await aheadCheck();
            expect(check({ ...lower, version: 'v2', etag: 'W/"e2"' })).toBe(true);
            // The version this device saw: not moved, decided by the counter as before
            expect(check({ ...lower, version: 'v1', etag: 'W/"e1"' })).toBe(false);
            // Equal or no counter: the stamps decide, as before
            expect(check({ ...lower, syncSeq: own, version: 'v2', etag: 'W/"e2"' })).toBe(false);
            expect(check({ ...lower, syncSeq: null, version: 'v2', etag: 'W/"e2"' })).toBe(false);
        });

        test('one the merge then cannot read holds automatic pushes, logged once; a pressed Push still writes', async () => {
            gist.writeHook = (options) => {
                if (options?.isAhead?.({ ...unordered, version: 'v2', etag: 'W/"e2"' })) {
                    throw new FakeGistError('behind', 'ahead');
                }
            };
            gist.readError = new FakeGistError('parse', 'The sync gist manifest is unreadable.');
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                for (let tick = 0; tick < 2; tick += 1) {
                    payload.text = `{"local":${tick + 3}}`;
                    expect(await syncManager.push({ silent: true, unattended: true })).toEqual({
                        ok: false,
                        reason: 'parse',
                    });
                }
                expect(gist.writes).toHaveLength(0);
                expect(
                    warn.mock.calls.filter(([line]) => String(line).includes('Automatic pushes are held'))
                ).toHaveLength(1);
            } finally {
                warn.mockRestore();
            }

            await syncManager.push();
            expect(gist.writes).toHaveLength(1);
        });
    });

    test('a pressed Push still replaces the gist, and clears the note', async () => {
        stored.map.toolasha_sync_unapplied = { since: remoteAt };
        await syncManager.push();
        expect(gist.writes[0].options.isAhead).toBeNull();
        expect(stored.map.toolasha_sync_unapplied).toBeNull();
    });

    test('the interval pull still stands down when both sides moved', async () => {
        const result = await syncManager.pull({ silent: true });
        expect(result).toMatchObject({ skipped: true, reason: 'conflict' });
        expect(payload.applyCalls).toBe(0);
    });

    test('the interval pull does not take what a merge left for this device; a startup pull does', async () => {
        stored.map.toolasha_sync_unapplied = { since: remoteAt };
        stored.map.toolasha_sync_lastSyncedAt = remoteAt;
        stored.map.toolasha_sync_lastSyncedSeq = 6;
        stored.map.toolasha_sync_lastHash = 'h:{"local":2}';

        expect((await syncManager.pull({ silent: true })).reason).toBe('not-newer');
        expect(payload.applyCalls).toBe(0);

        const result = await syncManager.pull({ silent: true, startup: true });
        expect(result.ok).toBe(true);
        expect(payload.applyOptions).toMatchObject({ mode: 'merge' });
        expect(stored.map.toolasha_sync_unapplied).toBeNull();
        expect(stored.map.toolasha_sync_baseline).toEqual({ of: remotePayload });
    });

    test('a startup pull merges into this device when both sides moved, instead of standing down', async () => {
        const result = await syncManager.pull({ silent: true, startup: true });
        expect(result.ok).toBe(true);
        expect(dialog.calls).toBe(0);
        expect(payload.applyOptions).toMatchObject({ mode: 'merge' });
        // This device held changes the gist lacks: the next automatic push owes them
        expect(stored.map.toolasha_sync_lastHash).toBe(`h:${remotePayload}`);
    });

    test('a pull someone asked for keeps the download-wins rule', async () => {
        stored.map.toolasha_sync_lastHash = 'h:{"local":2}';
        await syncManager.pull();
        expect(payload.applyOptions).toMatchObject({ mode: 'pull' });
    });

    describe('a pull of what this device already holds', () => {
        // One browser: the leader tab's own merged push is in the gist, with the
        // note that it holds news, and the gist's text orders the keys its own way
        beforeEach(() => {
            stored.map.toolasha_sync_unapplied = { since: remoteAt };
            stored.map.toolasha_sync_lastSyncedAt = remoteAt;
            stored.map.toolasha_sync_lastSyncedSeq = 6;
            stored.map.toolasha_sync_lastHash = 'h:{"local":2}';
        });

        test('a startup pull of the same content applies nothing, says nothing, and settles the note', async () => {
            payload.addsToRemote = () => false;

            const result = await syncManager.pull({ silent: true, startup: true });

            expect(result).toMatchObject({ ok: true, skipped: true, reason: 'same-content' });
            expect(payload.applyCalls ?? 0).toBe(0);
            expect(toasts).toHaveLength(0);
            expect(stored.map.toolasha_sync_unapplied).toBeNull();
            expect(stored.map.toolasha_sync_lastHash).toBe('h:{"local":2}');
            expect(stored.map.toolasha_sync_lastSyncedSeq).toBe(6);
            expect(stored.map.toolasha_sync_baseline).toEqual({ uploaded: remotePayload, local: '{"local":2}' });
        });

        test('a same-content pull still retries deletes an earlier pull could not land', async () => {
            payload.addsToRemote = () => false;

            const result = await syncManager.pull({ silent: true, startup: true });

            expect(result.reason).toBe('same-content');
            expect(payload.retries).toBe(1);
        });

        test('a same-content pull does not stand down while a displaced delete is still owed', async () => {
            payload.addsToRemote = () => false;
            payload.outstandingDeletes = 1;

            const result = await syncManager.pull({ silent: true, startup: true });

            expect(payload.retries).toBe(1);
            expect(result.reason).not.toBe('same-content');
            expect(payload.applyCalls).toBe(1);
        });

        test('the same text under another stamp is the same content, without comparing key by key', async () => {
            payload.text = '{"exportedAt":"2026-03-02T00:00:00.000Z","local":2}';
            gist.read = {
                manifest: { exportedAt: remoteAt, chunks: 1, syncSeq: 6 },
                payload: '{"exportedAt":"2026-03-01T00:00:00.000Z","local":2}',
            };
            payload.addsToRemote = () => {
                throw new Error('not asked when the fingerprints match');
            };

            const result = await syncManager.pull({ silent: true, startup: true });

            expect(result.reason).toBe('same-content');
            expect(payload.applyCalls ?? 0).toBe(0);
            expect(toasts).toHaveLength(0);
        });

        test('a download in another format is applied, so the apply can refuse it', async () => {
            payload.addsToRemote = () => false;
            payload.text = '{"formatVersion":1,"local":2}';
            gist.read = {
                manifest: { exportedAt: remoteAt, chunks: 1, syncSeq: 6 },
                payload: '{"formatVersion":2,"local":2}',
            };

            await syncManager.pull({ silent: true, startup: true });

            expect(payload.applyCalls).toBe(1);
        });

        test('a download whose key registry differs is applied, so the registry is learned', async () => {
            payload.addsToRemote = () => false;
            payload.text = '{"formatVersion":1,"local":2}';
            gist.read = {
                manifest: { exportedAt: remoteAt, chunks: 1, syncSeq: 6 },
                payload:
                    '{"formatVersion":1,"externalKeys":{"other-script":{"prefixes":{"otherPrefs_":1},"removed":{}}},"local":2}',
            };

            await syncManager.pull({ silent: true, startup: true });

            expect(payload.applyCalls).toBe(1);
        });

        test('a download that holds news for this device is still applied', async () => {
            payload.addsToRemote = (local, remote) => local === remotePayload && remote === '{"local":2}';

            await syncManager.pull({ silent: true, startup: true });

            expect(payload.applyCalls).toBe(1);
        });

        test('an apply that wrote nothing asks for no reload', async () => {
            payload.expected = { settings: 0, xpHistory: 0 };
            payload.unchanged = { settings: 3, xpHistory: 2 };

            const result = await syncManager.pull({ silent: true, startup: true });

            expect(payload.applyCalls).toBe(1);
            expect(result).toMatchObject({ ok: true, reason: 'wrote-nothing' });
            expect(toasts).toHaveLength(0);
            expect(stored.map.toolasha_sync_unapplied).toBeNull();
        });

        test('a silent pull that landed only live-safe records shows no reload toast', async () => {
            payload.expected = { combatStats: 1 };
            payload.unchanged = { combatStats: 6 };
            payload.merged = [{ label: 'Combat sessions', store: 'combatStats', key: 'combatSessionHistory_1' }];
            payload.latched = 0;

            const result = await syncManager.pull({ silent: true, startup: true });

            expect(result).toMatchObject({ ok: true });
            expect(toasts).toHaveLength(0);
            expect(lastPullSummary()).not.toBeNull();
        });

        test('a pressed pull that landed only live-safe records says so without asking for a reload', async () => {
            payload.expected = { combatStats: 1 };
            payload.unchanged = { combatStats: 6 };
            payload.merged = [{ label: 'Combat sessions', store: 'combatStats', key: 'combatSessionHistory_1' }];
            payload.latched = 0;

            await syncManager.pull();

            expect(toasts).toHaveLength(1);
            expect(toasts[0].message).toContain('Synced from GitHub');
            expect(toasts[0].message).not.toContain('Reload now');
        });

        test('a pull that latched nothing but could not combine a record says so without a reload sentence', async () => {
            payload.expected = { xpHistory: 1 };
            payload.latched = 0;
            payload.mergeFailed = [{ store: 'xpHistory', key: 'xpHistory_char', label: 'Skill XP history' }];

            await syncManager.pull({ silent: true, startup: true });

            expect(toasts).toHaveLength(1);
            expect(toasts[0].message).toContain('could not be combined');
            expect(toasts[0].message).toContain('Skill XP history');
            expect(toasts[0].message).not.toContain('Reload now');
            expect(toasts[0].message).not.toContain('will not be kept');
            expect(toasts[0].kind ?? toasts[0].options?.kind).toBe('warn');
        });

        test('a pull that latched nothing but held a record back says so without a reload sentence', async () => {
            payload.expected = { xpHistory: 1 };
            payload.latched = 0;
            payload.mergeHeld = [{ label: 'market history', store: 'marketplace' }];

            await syncManager.pull({ silent: true, startup: true });

            expect(toasts).toHaveLength(1);
            expect(toasts[0].message).toContain('market history');
            expect(toasts[0].message).toContain('Pushes are paused');
            expect(toasts[0].message).not.toContain('Reload now');
        });

        test('a pull that latched something and could not combine a record still asks for the reload', async () => {
            payload.expected = { xpHistory: 1 };
            payload.latched = 2;
            payload.mergeFailed = [{ store: 'xpHistory', key: 'xpHistory_char', label: 'Skill XP history' }];

            await syncManager.pull({ silent: true, startup: true });

            expect(toasts[0].message).toContain('could not be combined');
            expect(toasts[0].message).toContain('Reload now');
        });

        test('a silent pull that latched something still asks for the reload', async () => {
            payload.expected = { combatStats: 1, settings: 1 };
            payload.latched = 1;

            await syncManager.pull({ silent: true, startup: true });

            expect(toasts).toHaveLength(1);
            expect(toasts[0].message).toContain('Reload now');
        });

        test('a takeover while this device is built leaves the newer record alone', async () => {
            payload.addsToRemote = () => false;
            let finishBuild;
            payload.buildWait = new Promise((resolve) => {
                finishBuild = resolve;
            });

            const pulling = syncManager.pull({ silent: true, startup: true });
            await vi.waitFor(() => expect(storageCalls).toContain('buildPayloadJSON'));
            // The operation that took over has since recorded a newer exchange
            syncManager.cleanup();
            stored.map.toolasha_sync_lastSyncedSeq = 9;
            stored.map.toolasha_sync_lastHash = 'h:newer';
            finishBuild();

            expect(await pulling).toMatchObject({ skipped: true, reason: 'superseded' });
            expect(stored.map.toolasha_sync_lastSyncedSeq).toBe(9);
            expect(stored.map.toolasha_sync_lastHash).toBe('h:newer');
            expect(stored.map.toolasha_sync_baseline).toBeUndefined();
        });

        test('a hold left from an earlier version is cleared once this device matches the gist', async () => {
            payload.addsToRemote = () => false;
            stored.map.toolasha_sync_mergeHeld = { exportedAt: '2026-02-15T00:00:00.000Z', hash: 'h:older' };

            const result = await syncManager.pull({ silent: true, startup: true });

            expect(result.reason).toBe('same-content');
            expect(stored.map.toolasha_sync_mergeHeld).toBeNull();
        });

        test('an apply that wrote nothing keeps the summary an earlier reload toast opens', async () => {
            const earlier = { at: 'earlier', combined: 1, stores: [] };
            rememberPullSummary(earlier);
            payload.expected = { settings: 0 };
            payload.unchanged = { settings: 3 };

            await syncManager.pull({ silent: true, startup: true });

            expect(lastPullSummary()).toBe(earlier);
        });

        test('an apply that changed a record still asks for the reload, and counts what it left alone', async () => {
            payload.expected = { settings: 1, xpHistory: 0 };
            payload.unchanged = { settings: 3, xpHistory: 2 };

            await syncManager.pull({ silent: true, startup: true });

            expect(toasts).toHaveLength(1);
            expect(toasts[0].message).toContain('Reload now');
            expect(toasts[0].message).toContain('1 written whole');
            expect(toasts[0].message).toContain('5 already the same');
        });
    });
});

describe('one gist per game server', () => {
    const ID = '0123456789abcdef0123456789abcdef';
    const remote = (server) => ({
        manifest: {
            exportedAt: '2027-02-01T00:00:00.000Z',
            chunks: 1,
            hash: 'h:{"remote":1}',
            ...(server ? { server } : {}),
        },
        payload: '{"remote":1}',
    });
    /** A device that has synced with gist 'abc' before, and changed since */
    const linked = () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
        stored.map.toolasha_sync_lastHash = 'h:older';
    };

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    describe('discovery', () => {
        test('looks only for the gist of the server this page is on', async () => {
            vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
            await syncManager.push();
            expect(gist.findServers).toEqual(['test']);
            expect(gist.writes[0].manifest.server).toBe('test');
            expect(gist.writes[0].options.server).toBe('test');

            vi.stubGlobal('location', { hostname: 'www.milkywayidle.com' });
            stored.map = {};
            await syncManager.push();
            expect(gist.findServers).toEqual(['test', 'live']);
            expect(gist.writes[1].manifest.server).toBe('live');
        });

        test('several untagged gists: nothing is created, and automatic syncs say so once', async () => {
            gist.findError = new FakeGistError('ambiguous', 'Several gists could be live’s.');
            expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({
                ok: false,
                reason: 'ambiguous',
            });
            await syncManager.pull({ silent: true });
            await syncManager.push({ silent: true, unattended: true });
            expect(gist.writes).toHaveLength(0);
            expect(stored.map.toolasha_sync_gistId).toBeUndefined();
            expect(toasts).toHaveLength(1);
            expect(toasts[0].duration).toBe(0);
            expect(toasts[0].message).toContain('Gist ID');

            // A pressed push says it every time
            await syncManager.push();
            expect(toasts).toHaveLength(2);
            expect(gist.writes).toHaveLength(0);
        });

        test('no gist for this server: a pull says how to get one, a push creates one', async () => {
            expect(await syncManager.pull()).toMatchObject({ reason: 'no-gist' });
            expect(toasts[0].message).toContain('the live game');
            expect(toasts[0].message).toContain('Gist ID');
            await syncManager.push();
            expect(gist.writes[0].id).toBeNull();
        });
    });

    describe('Start a new gist', () => {
        test('the next push creates a gist instead of adopting the one discovery would find', async () => {
            gist.found = 'existing';
            linked();
            expect(await syncManager.startNewGist()).toMatchObject({ ok: true });
            expect(stored.map.toolasha_sync_gistId).toBeNull();
            expect(await syncManager.describeStatus()).toContain('creates a new gist');
            expect(await syncManager.pull()).toMatchObject({ reason: 'no-gist' });
            expect(toasts.at(-1).message).toContain('start a new gist');

            await syncManager.push();
            expect(gist.findServers).toEqual([]);
            expect(gist.writes[0].id).toBeNull();
            expect(stored.map.toolasha_sync_gistId).toBe('created-id');
            expect(stored.map.toolasha_sync_startNewGist).toBeNull();
        });

        test('a create that fails keeps the flag, so the retry does not fall back to discovery', async () => {
            gist.found = 'existing';
            await syncManager.startNewGist();
            gist.writeError = new FakeGistError('offline', 'Could not reach GitHub.');
            await syncManager.push();
            expect(stored.map.toolasha_sync_startNewGist).toBe(true);
            gist.writeError = null;
            await syncManager.push();
            expect(gist.findServers).toEqual([]);
            expect(gist.writes[0].id).toBeNull();
        });

        test('Unlink clears it', async () => {
            await syncManager.startNewGist();
            await syncManager.forgetGist();
            expect(stored.map.toolasha_sync_startNewGist).toBeNull();
        });
    });

    describe('the other server’s gist', () => {
        test('a pull, pressed or not, refuses it and applies nothing', async () => {
            linked();
            gist.read = remote('test');
            expect(await syncManager.pull()).toMatchObject({ ok: false, reason: 'wrong-server' });
            expect(payload.applyCalls).toBe(0);
            expect(toasts.at(-1).message).toContain('belongs to the test server');
            expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-08-01T00:00:00Z');

            toasts.length = 0;
            await syncManager.pull({ silent: true });
            await syncManager.pull({ silent: true, startup: true });
            expect(payload.applyCalls).toBe(0);
            expect(toasts).toHaveLength(1);
            expect(toasts[0].duration).toBe(0);
        });

        test('an encrypted one is refused as the other server’s, not asked for its passphrase', async () => {
            // The live game stuck on the test server's gist, with the test passphrase on it
            linked();
            const encrypted = remote('test');
            encrypted.manifest.encrypted = { salt: 's', iv: 'i' };
            gist.read = encrypted;
            expect(await syncManager.pull()).toMatchObject({ ok: false, reason: 'wrong-server' });
            expect(toasts.at(-1).message).toContain('belongs to the test server');

            toasts.length = 0;
            stored.map.toolasha_sync_unapplied = { since: '2026-08-02T00:00:00Z' };
            expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({
                reason: 'wrong-server',
            });
            expect(toasts).toHaveLength(1);
            expect(gist.writes).toHaveLength(0);
        });

        test('an untagged gist is pulled as before', async () => {
            linked();
            gist.read = remote(null);
            dialog.answer = 'pull';
            expect(await syncManager.pull()).toMatchObject({ ok: true });
            expect(payload.applyCalls).toBe(1);
        });

        test('an automatic push is held, with one sticky toast however many intervals pass', async () => {
            linked();
            gist.writeError = new FakeGistError('wrong-server', 'The sync gist belongs to the test server.');
            for (let tick = 0; tick < 3; tick += 1) {
                expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({
                    ok: false,
                    reason: 'wrong-server',
                });
            }
            expect(toasts).toHaveLength(1);
            expect(toasts[0].duration).toBe(0);
            expect(toasts[0].message).toContain('Gist ID');
        });

        test('an automatic merge refuses it before merging anything', async () => {
            linked();
            stored.map.toolasha_sync_unapplied = { since: '2026-08-02T00:00:00Z' };
            gist.read = remote('test');
            expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({
                reason: 'wrong-server',
            });
            expect(payload.uploadMerges).toBe(0);
            expect(gist.writes).toHaveLength(0);
        });

        test('an automatic push hands the write no way to say yes; a pressed one asks', async () => {
            linked();
            await syncManager.push({ silent: true, unattended: true });
            expect(gist.writes[0].options.server).toBe('live');
            expect(gist.writes[0].options.confirmServer).toBeNull();

            // What the write's own check would do over a gist the listing says is the test server's
            const answers = [];
            gist.writeAsk = async (options) => {
                answers.push(await options.confirmServer('test'));
                if (!answers.at(-1)) throw new FakeGistError('cancelled', 'The push was cancelled.');
            };
            gist.read = remote(null);
            dialog.answer = null;
            expect(await syncManager.push()).toMatchObject({ reason: 'cancelled' });
            expect(dialog.last.title).toContain('the test server');
            expect(dialog.last.message).toContain('Gist ID');
            dialog.answer = 'push';
            expect(await syncManager.push()).toMatchObject({ ok: true });
            expect(answers).toEqual([false, true]);
        });
    });

    describe('a first push to a gist this device never synced with', () => {
        test('offers to merge, and merging asks once and folds the gist in', async () => {
            stored.map.toolasha_sync_gistId = 'abc';
            gist.read = remote(null);
            dialog.answer = 'merge';
            expect(await syncManager.push()).toMatchObject({ ok: true });
            expect(dialog.calls).toBe(1);
            expect(payload.uploadMerges).toBe(1);
            expect(gist.writes).toHaveLength(1);
            expect(gist.writes[0].chunks.join('')).not.toBe('{"local":1}');
        });

        test('a merge whose download fails says why instead of failing quietly', async () => {
            stored.map.toolasha_sync_gistId = 'abc';
            gist.readError = new FakeGistError('passphrase', 'This sync gist is encrypted.');
            dialog.answer = 'merge';
            expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'passphrase' });
            expect(toasts.at(-1).message).toContain('encrypted');
            expect(gist.writes).toHaveLength(0);
        });
    });

    describe('the Gist ID box', () => {
        test('an invalid id changes nothing and asks GitHub nothing', async () => {
            linked();
            expect(await syncManager.useGist('not a gist')).toMatchObject({ ok: false, reason: 'invalid' });
            expect(gist.inspected).toEqual([]);
            expect(stored.map.toolasha_sync_gistId).toBe('abc');
        });

        test('a pasted link is read for its id, and the device forgets the old gist', async () => {
            linked();
            stored.map.toolasha_sync_gistVersion = { gistId: 'abc', etag: 'W/"e1"', files: {}, current: true };
            stored.map.toolasha_sync_lastSyncedSeq = 9;
            stored.map.toolasha_sync_baseline = { some: 'hash' };
            const result = await syncManager.useGist(`https://gist.github.com/someone/${ID}`);
            expect(result).toMatchObject({ ok: true, gistId: ID });
            expect(gist.inspected).toEqual([ID]);
            expect(stored.map.toolasha_sync_gistId).toBe(ID);
            for (const key of [
                'toolasha_sync_lastSyncedAt',
                'toolasha_sync_lastHash',
                'toolasha_sync_gistVersion',
                'toolasha_sync_lastSyncedSeq',
                'toolasha_sync_baseline',
                'toolasha_sync_startNewGist',
            ]) {
                expect(stored.map[key]).toBeNull();
            }
            expect(await syncManager.gistLinkState()).toMatchObject({ gistId: ID, startNew: false });
        });

        test('the first exchange with the chosen gist downloads it whole and applies it', async () => {
            linked();
            // What this device last exchanged with its old gist is the very content of the new one:
            // a stale fingerprint or ETag must not settle the first pull as already in step
            stored.map.toolasha_sync_lastHash = 'h:{"remote":1}';
            stored.map.toolasha_sync_gistVersion = { gistId: ID, etag: 'W/"e1"', files: {}, current: true };
            gist.remoteEtag = 'W/"e1"';
            gist.remoteFiles = {};
            await syncManager.useGist(ID);
            gist.read = remote(null);

            await syncManager.pull();
            expect(gist.readOptions[0]).toBeUndefined();
            expect(payload.applyCalls).toBe(1);
            expect(payload.applyOptions.mode).toBe('pull');
        });

        test('an automatic push waits for that first pull, and a pressed one asks first', async () => {
            await syncManager.useGist(ID);
            expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({
                reason: 'never-synced',
            });
            dialog.answer = null;
            expect(await syncManager.push()).toMatchObject({ reason: 'cancelled' });
            expect(dialog.last.choices.map((choice) => choice.value)).toEqual(['merge', 'push', null]);
            expect(gist.writes).toHaveLength(0);
        });

        test('an id that 404s changes nothing', async () => {
            linked();
            gist.inspectError = new FakeGistError('not-found', 'That gist no longer exists.');
            const result = await syncManager.useGist(ID);
            expect(result).toMatchObject({ ok: false, reason: 'not-found' });
            expect(result.message).toContain('Nothing was changed');
            expect(stored.map.toolasha_sync_gistId).toBe('abc');
            expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-08-01T00:00:00Z');
        });

        test('the other server’s gist is refused; an untagged one is taken', async () => {
            linked();
            gist.inspect = { server: 'test' };
            const refused = await syncManager.useGist(ID);
            expect(refused).toMatchObject({ ok: false, reason: 'wrong-server' });
            expect(refused.message).toContain('the test server');
            expect(stored.map.toolasha_sync_gistId).toBe('abc');

            vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
            gist.inspect = { server: null };
            expect(await syncManager.useGist(ID)).toMatchObject({ ok: true });
            expect(stored.map.toolasha_sync_gistId).toBe(ID);
        });

        test('a gist with no sync data in it is linked, and says the next push fills it', async () => {
            gist.inspect = { isSyncGist: false };
            const result = await syncManager.useGist(ID);
            expect(result.ok).toBe(true);
            expect(result.message).toContain('no sync data yet');
        });

        test('the id already in use keeps what this device knows about it', async () => {
            stored.map.toolasha_sync_gistId = ID;
            stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
            expect(await syncManager.useGist(ID.toUpperCase())).toMatchObject({ ok: true, reason: 'unchanged' });
            expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-08-01T00:00:00Z');
        });

        test('not while a sync is running: its result would record the old gist over the new one', async () => {
            linked();
            syncManager.busy = 7;
            syncManager.busySince = Date.now();
            expect(await syncManager.useGist(ID)).toMatchObject({ ok: false, reason: 'busy' });
            expect(await syncManager.startNewGist()).toMatchObject({ ok: false, reason: 'busy' });
            expect(gist.inspected).toEqual([]);
            expect(stored.map.toolasha_sync_gistId).toBe('abc');
            syncManager.busy = false;
        });

        test('with no token it says to add one', async () => {
            settings.values.sync_token = '';
            expect(await syncManager.useGist(ID)).toMatchObject({ ok: false, reason: 'no-token' });
        });
    });
});

describe('a chosen gist, after review', () => {
    const ID = '0123456789abcdef0123456789abcdef';
    const remote = (server) => ({
        manifest: {
            exportedAt: '2027-02-01T00:00:00.000Z',
            chunks: 1,
            hash: 'h:{"remote":1}',
            ...(server ? { server } : {}),
        },
        payload: '{"remote":1}',
    });

    test('automatic pulls apply nothing until the first pressed exchange with the chosen gist', async () => {
        const result = await syncManager.useGist(ID);
        expect(result.message).toContain('Merge with the gist and push');
        expect(result.message).toContain('Pull, which takes the gist');
        gist.read = remote(null);

        expect(await syncManager.pull({ silent: true, startup: true })).toMatchObject({ reason: 'link-pending' });
        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'link-pending' });
        expect(payload.applyCalls).toBe(0);
        expect(gist.readCalls).toBe(0);
        expect(await syncManager.describeStatus()).toContain('Merge with the gist and push');

        // A pressed Pull is the first exchange; automatic sync runs from then on
        expect(await syncManager.pull()).toMatchObject({ ok: true });
        expect(payload.applyCalls).toBe(1);
        expect(stored.map.toolasha_sync_linkPending).toBeNull();
        gist.read = { ...remote(null), manifest: { ...remote(null).manifest, exportedAt: '2027-03-01T00:00:00Z' } };
        await syncManager.pull({ silent: true });
        expect(gist.readCalls).toBe(2);
    });

    test('a pressed merge onto the chosen gist also ends the hold', async () => {
        await syncManager.useGist(ID);
        gist.read = remote(null);
        dialog.answer = 'merge';
        expect(await syncManager.push()).toMatchObject({ ok: true });
        expect(stored.map.toolasha_sync_linkPending).toBeNull();
    });

    test('Start a new gist holds automatic pulls too, until the pressed push creates it', async () => {
        await syncManager.startNewGist();
        expect(stored.map.toolasha_sync_linkPending).toBe(true);
        await syncManager.push();
        expect(stored.map.toolasha_sync_linkPending).toBeNull();
    });

    test('a pressed merge that cannot be merged says why', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote(null);
        payload.mergeThrows = new Error('newer format');
        dialog.answer = 'merge';
        expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'unmergeable' });
        expect(toasts.at(-1).message).toContain('could not be merged');
        expect(toasts.at(-1).message).toContain('newer format');
    });

    test('a pressed merge that pushes nothing says so, both ways it can', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote(null);
        dialog.answer = 'merge';
        payload.addsToRemote = () => false;
        payload.remoteAdds = false;
        expect(await syncManager.push()).toMatchObject({ reason: 'in-step' });
        expect(toasts.at(-1).message).toContain('already holds the same data');

        stored.map = { toolasha_sync_gistId: 'abc' };
        payload.remoteAdds = true;
        expect(await syncManager.push()).toMatchObject({ reason: 'gist-has-it' });
        expect(toasts.at(-1).message).toContain('Pull');
        // True: the gist holds what this device has not applied, and the pressed Pull takes it
        expect(stored.map.toolasha_sync_unapplied).toEqual({ since: '2027-02-01T00:00:00.000Z' });
        expect(gist.writes).toHaveLength(0);
    });

    test('a pressed merge refuses the other server’s gist; a plain pressed push still asks', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = remote('test');
        dialog.answer = 'merge';
        expect(await syncManager.push()).toMatchObject({ ok: false, reason: 'wrong-server' });
        expect(payload.uploadMerges).toBe(0);
        expect(gist.writes).toHaveLength(0);
        expect(toasts.at(-1).message).toContain('belongs to the test server');
    });

    test('a public gist, or one holding other files, is refused; an empty one is taken', async () => {
        gist.inspect = { public: true };
        const pub = await syncManager.useGist(ID);
        expect(pub).toMatchObject({ ok: false, reason: 'public' });
        expect(pub.message).toContain('public');

        gist.inspect = { isSyncGist: false, otherFiles: 2 };
        const other = await syncManager.useGist(ID);
        expect(other).toMatchObject({ ok: false, reason: 'not-sync' });
        expect(stored.map.toolasha_sync_gistId).toBeUndefined();

        gist.inspect = { isSyncGist: false, otherFiles: 0 };
        const empty = await syncManager.useGist(ID);
        expect(empty.ok).toBe(true);
        expect(empty.message).toContain('holds no sync data');
        expect(empty.message).toContain('next Push writes into it');
    });

    test('Unlink waits for a running sync like the other link changes', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        syncManager.busy = 9;
        syncManager.busySince = Date.now();
        expect(await syncManager.forgetGist()).toMatchObject({ ok: false, reason: 'busy' });
        expect(stored.map.toolasha_sync_gistId).toBe('abc');
        syncManager.busy = false;
        expect(await syncManager.forgetGist()).toMatchObject({ ok: true });
        expect(stored.map.toolasha_sync_gistId).toBeNull();
    });

    test('a gist forgotten on not-found tells whoever shows the link', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        const seen = [];
        const off = syncManager.onLinkChange(() => seen.push(1));
        gist.readError = new FakeGistError('not-found', 'That gist no longer exists.');
        await syncManager.pull();
        expect(stored.map.toolasha_sync_gistId).toBeNull();
        expect(seen.length).toBeGreaterThan(0);
        off();
    });
});

describe('a push whose write replaced the other server’s', () => {
    test('is not folded in: the gist goes back to that write, and automatic pushes are held', async () => {
        // A test-server Push, confirmed over the gist, landed between this live push's listing and its write
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
        stored.map.toolasha_sync_lastHash = 'h:older';
        gist.interveningQueue = [['vTest']];
        gist.revisions = {
            vTest: {
                manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z', server: 'test' },
                server: 'test',
                payload: '{"test":1}',
            },
        };

        expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({
            ok: false,
            reason: 'wrong-server',
        });
        expect(payload.uploadMerges).toBe(0);
        expect(gist.writes).toHaveLength(2);
        expect(gist.writes[1].manifest.server).toBe('test');
        expect(gist.writes[1].chunks.join('')).toBe('{"test":1}');
        expect(toasts).toHaveLength(1);
        expect(toasts[0].message).toContain('belongs to the test server');
        // This device did not record a success over a gist that is now the test server's
        expect(stored.map.toolasha_sync_lastHash).toBe('h:older');
    });

    test('a restore passes the revision’s resolved server, which an old build’s manifest lacks', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        // An old build pushed to a test-marked gist: the marker survives, the manifest says nothing
        gist.revisions = {
            vOld: {
                manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z' },
                server: 'test',
                payload: '{"test":1}',
            },
        };
        gist.headVersion = 'vMine';
        await syncManager._restoreReplaced('tok', 'abc', 'vOld', [], { version: 'vMine' });
        expect(gist.writes.at(-1).options).toMatchObject({ unattended: true, markerServer: 'test' });
        expect(gist.writes.at(-1).options.server).toBeUndefined();
    });

    test('older replaced revisions of the other server are not folded into a restore', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        const revision = (server, text) => ({
            manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z', server },
            server,
            payload: text,
        });
        gist.revisions = { vTest: revision('test', '{"test":1}'), vLive: revision('live', '{"live":1}') };
        gist.headVersion = 'vMine';
        await syncManager._restoreReplaced('tok', 'abc', 'vLive', ['vTest'], { version: 'vMine' });
        expect(payload.uploadMerges).toBe(0);
        expect(gist.writes.at(-1).chunks.join('')).toBe('{"live":1}');
    });
});

describe('the first-push Merge against a gist holding more than this device syncs', () => {
    const everythingGist = () => {
        const text = JSON.stringify({
            syncScope: 'everything',
            stores: { settings: { a: 1 }, xpHistory: { k: [1, 2] }, marketHistory: { m: 1 } },
        });
        return { manifest: { exportedAt: '2027-02-01T00:00:00.000Z', chunks: 1, hash: `h:${text}` }, payload: text };
    };

    beforeEach(() => {
        stored.map.toolasha_sync_gistId = 'abc';
        gist.read = everythingGist();
    });

    test('says which stores a Settings-only merge would remove, and cancelling changes nothing', async () => {
        const answers = ['merge', null];
        dialog.answer = null;
        const asked = [];
        const realAnswer = Object.getOwnPropertyDescriptor(dialog, 'answer');
        Object.defineProperty(dialog, 'answer', {
            configurable: true,
            get: () => answers.shift() ?? null,
            set: () => {},
        });
        try {
            expect(await syncManager.push()).toMatchObject({ reason: 'cancelled' });
            asked.push(dialog.last);
        } finally {
            Object.defineProperty(dialog, 'answer', realAnswer);
        }
        expect(dialog.calls).toBe(2);
        expect(asked[0].message).toContain('xpHistory');
        expect(asked[0].message).toContain('marketHistory');
        expect(asked[0].message).toContain('Everything');
        expect(payload.uploadMerges).toBe(0);
        expect(gist.writes).toHaveLength(0);
    });

    test('a device syncing Everything is not asked again', async () => {
        settings.values.sync_scope = 'everything';
        dialog.answer = 'merge';
        expect(await syncManager.push()).toMatchObject({ ok: true });
        expect(dialog.calls).toBe(1);
        expect(payload.uploadMerges).toBe(1);
    });
});

describe('a pull hashes its download once, in slices, and decides as before', () => {
    const body = '{"remote":1}';
    const download = (exportedAt = '2026-02-01T00:00:00.000Z', text = body) => ({
        manifest: { exportedAt, chunks: 1, hash: `h:${text}`, bytes: text.length },
        payload: text,
    });
    const hashesOf = (text) => ({
        sliced: payload.slicedHashed.filter((hashed) => hashed === text).length,
        plain: payload.plainHashed.filter((hashed) => hashed === text).length,
    });

    test('an interval pull that applies: one sliced pass over the download, the same records kept', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        gist.read = download();

        const result = await syncManager.pull({ silent: true });

        expect(result.ok).toBe(true);
        expect(payload.applied).toBe(body);
        // The fold of this device into the gist adds something, so the gist's own text is remembered
        expect(stored.map.toolasha_sync_lastHash).toBe(`h:${body}`);
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-02-01T00:00:00.000Z');
        expect(hashesOf(body)).toEqual({ sliced: 1, plain: 0 });
        // This device's own build is hashed in slices too
        expect(payload.plainHashed).toEqual([]);
    });

    test('records held back mark the download by its content hash, and the retry recognizes it', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        gist.read = download();
        payload.mergeHeld = [{ store: 'marketplace', key: 'market', label: 'market history' }];

        await syncManager.pull({ silent: true });

        expect(stored.map.toolasha_sync_mergeHeld).toEqual({
            exportedAt: '2026-02-01T00:00:00.000Z',
            hash: `h:${body}`,
            keys: [{ store: 'marketplace', key: 'market' }],
        });
        expect(hashesOf(body)).toEqual({ sliced: 1, plain: 0 });

        // The same version again: the marker's hash matches, so the pull is the retry
        payload.mergeHeld = [];
        payload.slicedHashed = [];
        await syncManager.pull({ silent: true });

        expect(payload.applyCalls).toBe(2);
        expect(payload.applyOptions).toMatchObject({
            retryHeld: true,
            heldKeys: [{ store: 'marketplace', key: 'market' }],
        });
        expect(hashesOf(body)).toEqual({ sliced: 1, plain: 0 });
    });

    test("a download that is this device's last exchange settles in step, hashed once", async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = `h:${body}`;
        gist.read = download();

        expect(await syncManager.pull({ silent: true })).toMatchObject({ skipped: true, reason: 'in-step' });
        expect(payload.applied).toBeUndefined();
        expect(hashesOf(body)).toEqual({ sliced: 1, plain: 0 });
    });

    test('a download holding what this device holds, in another order, stands down', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"older":1}';
        gist.read = download('2026-02-01T00:00:00.000Z', '{"b":2,"a":1}');
        payload.text = '{"a":1,"b":2}';
        // Neither side adds anything to the other
        payload.addsToRemote = () => false;

        expect(await syncManager.pull({ silent: true })).toMatchObject({ skipped: true, reason: 'same-content' });
        expect(payload.applied).toBeUndefined();
        expect(stored.map.toolasha_sync_lastHash).toBe('h:{"a":1,"b":2}');
        expect(hashesOf('{"b":2,"a":1}')).toEqual({ sliced: 1, plain: 0 });
    });

    test('a download whose format differs, or that does not parse, still reaches the apply', async () => {
        for (const text of ['{"formatVersion":2,"remote":1}', 'not json at all']) {
            stored.map = {
                toolasha_sync_gistId: 'abc',
                toolasha_sync_lastSyncedAt: '2026-01-01T00:00:00.000Z',
                toolasha_sync_lastHash: 'h:{"local":1}',
            };
            payload.applied = undefined;
            payload.addsToRemote = () => false;
            gist.read = download('2026-02-01T00:00:00.000Z', text);

            const result = await syncManager.pull({ silent: true });

            expect(result.ok).toBe(true);
            expect(payload.applied).toBe(text);
        }
    });
});

describe('the stopped-after-apply toast says what the player must do', () => {
    const held = [{ store: 'marketplace', key: 'market', label: 'market history' }];
    const failedMerge = [{ store: 'xpHistory', key: 'log_c1', label: 'log' }];
    const stop = (imported) => {
        toasts.length = 0;
        const result = syncManager._stoppedAfterApply(imported);
        expect(result).toEqual({ ok: false, reason: 'stopped-after-apply' });
        return toasts.at(-1);
    };

    test('an incomplete import asks for a reload, since a timed-out write may still land', () => {
        const toast = stop({ latched: 0, complete: false, mergeFailed: undefined, mergeHeld: undefined });
        expect(toast.message).toContain('Reload and pull again');
    });

    test('an incomplete import with held records still asks for a reload', () => {
        expect(stop({ latched: 0, complete: false, mergeHeld: held }).message).toContain('Reload and pull again');
    });

    test('only the cases that ask for a reload are logged as reload prompts', () => {
        reloadPrompts.length = 0;
        stop({ latched: 0, complete: false, mergeHeld: held });
        expect(reloadPrompts).toHaveLength(1);
        expect(reloadPrompts[0]).toMatchObject({ source: 'sync-pull' });
        toasts.at(-1).onClose('dismiss');
        expect(reloadPrompts[0].outcome).toBe('dismissed');
        stop({ latched: 0, complete: true, mergeHeld: held });
        stop({ latched: 0, complete: true, mergeFailed: failedMerge });
        expect(reloadPrompts).toHaveLength(1);
        stop({ latched: 1, complete: true });
        expect(reloadPrompts).toHaveLength(2);
    });

    test('held records alone ask only for another pull', () => {
        const message = stop({ latched: 0, complete: true, mergeHeld: held }).message;
        expect(message).toContain('Pull again');
        expect(message).not.toContain('Reload');
    });

    test('records that took the downloaded copy whole do not claim the import stopped early', () => {
        const message = stop({ latched: 0, complete: true, mergeFailed: failedMerge }).message;
        expect(message).not.toContain('stopped before');
        expect(message).toContain('downloaded one whole');
        expect(message).not.toContain('Reload');
    });

    test('a latched import still says reload now, whatever else is set', () => {
        expect(stop({ latched: 2, complete: false, mergeFailed: failedMerge }).message).toContain('Reload now');
    });

    test('a clean import with nothing latched says nothing', () => {
        toasts.length = 0;
        syncManager._stoppedAfterApply({ latched: 0, complete: true });
        expect(toasts).toHaveLength(0);
    });
});

describe("the gist client's kept chunks are dropped when they can no longer be read", () => {
    /** Change a setting and tell its listeners, as config does */
    const change = async (key, value) => {
        settings.values[key] = value;
        for (const callback of [...(settings.listeners[key] || [])]) await callback(value);
    };

    afterEach(() => {
        syncManager.cleanup();
        settings.values.sync_enabled = true;
        settings.values.sync_token = 'ghp_secret';
    });

    test('turning sync off drops them; turning it on does not', async () => {
        await syncManager.initialize();
        rawCache.clears = 0;
        await change('sync_enabled', true);
        expect(rawCache.clears).toBe(0);
        await change('sync_enabled', false);
        expect(rawCache.clears).toBe(1);
    });

    test('a new token drops them', async () => {
        await syncManager.initialize();
        rawCache.clears = 0;
        await change('sync_token', 'ghp_other');
        expect(rawCache.clears).toBe(1);
    });

    test('another gist, or none, drops them', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        rawCache.clears = 0;
        await syncManager.forgetGist();
        expect(rawCache.clears).toBe(1);
        await syncManager.startNewGist();
        expect(rawCache.clears).toBe(2);
    });

    test('teardown drops them', async () => {
        await syncManager.initialize();
        rawCache.clears = 0;
        syncManager.cleanup();
        expect(rawCache.clears).toBe(1);
    });
});

describe('a sync record that cannot be read', () => {
    const BASELINE = 'toolasha_sync_baseline';
    const remote = (exportedAt, body = '{"remote":1}') => ({
        manifest: { exportedAt, chunks: 1, hash: `h:${body}`, bytes: body.length },
        payload: body,
    });
    /** A record damaged on disk: every read fails, and storage lists it */
    const damage = (key) => {
        stored.unreadable.add(key);
        stored.damaged.push(key);
    };
    let warn;

    beforeEach(() => {
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        // What the last exchange left: without it, a merge takes the gist's copy of every key
        stored.map[BASELINE] = { 'settings\u0000key': 'hash-at-last-exchange' };
        gist.read = remote('2026-02-01T00:00:00.000Z');
    });

    afterEach(() => {
        warn.mockRestore();
    });

    test('a damaged baseline stops a pull before anything is applied, and names the remedy', async () => {
        damage(BASELINE);
        const result = await syncManager.pull({ silent: true, startup: true });
        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        expect(payload.applyCalls).toBe(0);
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-01-01T00:00:00.000Z');
        expect(toasts.at(-1).message).toContain('damaged');
        expect(toasts.at(-1).message).toContain('Unlink gist');
        // What Unlink costs, said beside it, and a notice that stays up until read
        expect(toasts.at(-1).message).toContain("may then take the gist's copy");
        expect(toasts.at(-1).duration).toBe(0);
    });

    test('a read that failed for now does not use up the one notice of a damaged record', async () => {
        stored.unreadable.add(BASELINE);
        await syncManager.pull({ silent: true, startup: true });
        expect(toasts).toHaveLength(1);
        expect(toasts[0].message).toContain('tries again');

        // Now found damaged: an automatic sync still says so, once
        stored.damaged.push(BASELINE);
        await syncManager.pull({ silent: true, startup: true });
        expect(toasts).toHaveLength(2);
        expect(toasts[1].message).toContain('damaged');
        await syncManager.pull({ silent: true, startup: true });
        expect(toasts).toHaveLength(2);
    });

    test('a baseline read that failed for now stops the pull too, and says it tries again', async () => {
        stored.unreadable.add(BASELINE);
        const result = await syncManager.pull();
        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        expect(payload.applyCalls).toBe(0);
        expect(toasts.at(-1).message).toContain('tries again');
    });

    test('a missing baseline is not a damaged one: the pull applies as it always has', async () => {
        delete stored.map[BASELINE];
        const result = await syncManager.pull();
        expect(result.ok).toBe(true);
        expect(payload.applyCalls).toBe(1);
        expect(payload.applyOptions.baseline).toBeNull();
    });

    test('a damaged held-back marker refuses the push rather than reading as none', async () => {
        stored.map.toolasha_sync_mergeHeld = { exportedAt: 'x', hash: 'y', keys: [{ store: 'a', key: 'b' }] };
        damage('toolasha_sync_mergeHeld');
        payload.text = '{"local":2}';
        const result = await syncManager.push();
        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        expect(gist.writes).toHaveLength(0);
    });

    test('a restore over a damaged baseline leaves it alone instead of replacing it with the marker', async () => {
        damage(BASELINE);
        const recorded = await syncManager.noteFullRestore({ stores: { settings: { a: 1 } } }, ['settings']);
        expect(recorded).toBe(false);
        expect(stored.map[BASELINE]).toEqual({ 'settings\u0000key': 'hash-at-last-exchange' });
        expect(stored.putAlls.flat()).not.toContain(BASELINE);
    });

    test('a restore with no baseline yet records the marker as before', async () => {
        delete stored.map[BASELINE];
        const recorded = await syncManager.noteFullRestore({ stores: { settings: { a: 1 } } }, ['settings']);
        expect(recorded).toBe(true);
        expect(Object.values(stored.map[BASELINE])[0]).toMatchObject({ keys: { settings: ['a'] } });
    });

    test('Unlink gist rewrites a damaged baseline, and sync no longer stops on it', async () => {
        damage(BASELINE);
        expect((await syncManager.pull()).reason).toBe('store-unreadable');
        await syncManager.forgetGist();
        expect(stored.damaged).not.toContain(BASELINE);
        expect(stored.map[BASELINE]).toBeNull();
        // No gist linked now, and the account has none: the pull says so instead of stopping on the record
        expect(await syncManager.pull()).toMatchObject({ skipped: true, reason: 'no-gist' });
    });
});

describe('a push whose write replaced another device’s, with a baseline that cannot be read', () => {
    test('puts the replaced write back instead of folding it in without the baseline', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
        stored.map.toolasha_sync_lastHash = 'h:older';
        stored.map.toolasha_sync_baseline = { kept: 'hash' };
        // Read fine before the write; found damaged by the read after it
        const { default: storageFake } = await import('../../core/storage.js');
        const originalTryGet = storageFake.tryGet;
        let baselineReads = 0;
        const read = vi.spyOn(storageFake, 'tryGet').mockImplementation(async (key, ...args) => {
            if (key === 'toolasha_sync_baseline' && ++baselineReads > 1 && !stored.damaged.includes(key)) {
                stored.unreadable.add(key);
                stored.damaged.push(key);
            }
            return originalTryGet(key, ...args);
        });
        gist.interveningQueue = [['vOther']];
        gist.revisions = {
            vOther: {
                manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z', server: 'live' },
                server: 'live',
                payload: '{"other":1}',
            },
        };
        try {
            expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({
                ok: false,
                reason: 'storage',
            });
        } finally {
            read.mockRestore();
            warn.mockRestore();
        }
        expect(baselineReads).toBe(2);
        expect(payload.uploadMerges ?? 0).toBe(0);
        expect(gist.writes).toHaveLength(2);
        expect(gist.writes[1].chunks.join('')).toBe('{"other":1}');
        expect(stored.map.toolasha_sync_lastHash).toBe('h:older');
    });
});

describe('a merging pull whose push back fails after the pull applied', () => {
    beforeEach(() => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = {
            manifest: { exportedAt: '2026-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}', bytes: 12 },
            payload: '{"remote":1}',
        };
        payload.merged = [{ store: 'settings', key: 'treasureTally_char', label: 'Treasure tally' }];
        dialog.answer = 'merge';
    });

    test('says the pull applied, and leaves this device owing a push', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        gist.writeError = new TypeError('files is not iterable');
        const result = await syncManager.pull();
        error.mockRestore();

        // What the pull did stands: it is applied, so the failure is the push's
        expect(payload.applied).toBe('{"remote":1}');
        expect(result).toMatchObject({ ok: false, reason: 'error', pullApplied: true });
        const toast = toasts.at(-1).message;
        expect(toast).toContain('pull applied');
        expect(toast).not.toContain('Sync pull failed');
        // The fingerprint the pull stored matched the union, so the next push would have called it unchanged
        expect(stored.map.toolasha_sync_lastHash).toMatch(/^unsettled:/);
    });

    test('a damaged record the push back reads is not called a failed pull', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { default: storageFake } = await import('../../core/storage.js');
        const originalTryGet = storageFake.tryGet;
        const key = 'toolasha_sync_mergeHeld';
        const read = vi.spyOn(storageFake, 'tryGet').mockImplementation(async (name, ...args) => {
            // Readable for the pull, damaged by the time the push back looks
            if (name === key && payload.applied !== undefined && !stored.damaged.includes(key)) {
                stored.unreadable.add(key);
                stored.damaged.push(key);
            }
            return originalTryGet(name, ...args);
        });
        let result;
        try {
            result = await syncManager.pull();
        } finally {
            read.mockRestore();
            warn.mockRestore();
        }

        expect(payload.applied).toBe('{"remote":1}');
        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable', pullApplied: true });
        const toast = toasts.at(-1).message;
        expect(toast).toContain('pull applied');
        expect(toast).toContain('damaged');
        expect(toast).not.toContain('nothing was synced or changed');
        expect(gist.writes).toHaveLength(0);
    });

    test('a push back that fails with a gist error also leaves the push owed', async () => {
        gist.writeError = new FakeGistError('offline', 'Could not reach GitHub.');
        const result = await syncManager.pull();
        expect(result).toMatchObject({ ok: false, pullApplied: true });
        expect(stored.map.toolasha_sync_lastHash).toMatch(/^unsettled:/);
    });
});

describe('a push whose rewrite pass cannot read a record', () => {
    test('puts the replaced write back, and records no success for this device', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
        stored.map.toolasha_sync_lastHash = 'h:older';
        stored.map.toolasha_sync_lastPushedVersion = 'vPrev';
        stored.map.toolasha_sync_baseline = { kept: 'hash' };
        const { default: storageFake } = await import('../../core/storage.js');
        const originalTryGet = storageFake.tryGet;
        const key = 'toolasha_sync_mergeHeld';
        let reads = 0;
        // Readable for the first pass (its two checks), damaged when the rewrite looks
        const read = vi.spyOn(storageFake, 'tryGet').mockImplementation(async (name, ...args) => {
            if (name === key && ++reads > 2 && !stored.damaged.includes(key)) {
                stored.unreadable.add(key);
                stored.damaged.push(key);
            }
            return originalTryGet(name, ...args);
        });
        gist.interveningQueue = [['vOther']];
        gist.revisions = {
            vOther: {
                manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z', server: 'live' },
                server: 'live',
                payload: '{"other":1}',
            },
        };
        let result;
        try {
            result = await syncManager.push({ silent: true, unattended: true });
        } finally {
            read.mockRestore();
            warn.mockRestore();
        }

        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        // First pass, then the other device's write put back: "the gist's copy is untouched" holds
        expect(gist.writes).toHaveLength(2);
        expect(gist.writes[1].chunks.join('')).toBe('{"other":1}');
        // Nothing of this device's pass was recorded, so the other device finds its push replaced
        expect(stored.map.toolasha_sync_lastHash).toBe('h:older');
        expect(stored.map.toolasha_sync_lastPushedVersion).toBe('vPrev');
        expect(stored.map.toolasha_sync_lastSyncedAt).toBe('2026-08-01T00:00:00Z');
    });
});

describe('putting back a push this device replaced, after a rewrite pass that cannot read a record', () => {
    const KEY = 'toolasha_sync_mergeHeld';
    const revision = (text) => ({
        manifest: { toolashaSync: 1, chunks: 1, exportedAt: '2026-10-28T00:00:00Z', server: 'live' },
        server: 'live',
        payload: text,
    });
    let warn;
    let read;

    /** The mergeHeld record reads fine for `okReads` reads, then is damaged */
    const damageAfter = async (okReads) => {
        const { default: storageFake } = await import('../../core/storage.js');
        const originalTryGet = storageFake.tryGet;
        let reads = 0;
        read = vi.spyOn(storageFake, 'tryGet').mockImplementation(async (name, ...args) => {
            if (name === KEY && ++reads > okReads && !stored.damaged.includes(KEY)) {
                stored.unreadable.add(KEY);
                stored.damaged.push(KEY);
            }
            return originalTryGet(name, ...args);
        });
    };

    beforeEach(() => {
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-08-01T00:00:00Z';
        stored.map.toolasha_sync_lastHash = 'h:older';
        stored.map.toolasha_sync_baseline = { kept: 'hash' };
    });

    afterEach(() => {
        read?.mockRestore();
        warn.mockRestore();
        vi.spyOn(console, 'error').mockRestore();
    });

    test('a third device that wrote on top of the first pass is not written over', async () => {
        await damageAfter(2);
        gist.interveningQueue = [['vOther']];
        gist.revisions = { vOther: revision('{"other":1}') };
        // Another device pushed after this device's first pass, before the restore looked
        gist.headVersion = 'vThird';

        const result = await syncManager.push({ silent: true, unattended: true });

        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        expect(gist.writes).toHaveLength(1);
        // The record's "gist untouched" claim is not made over a gist this push did write
        expect(toasts.at(-1).message).not.toContain('untouched');
        expect(toasts.at(-1).message).toContain('may have replaced');
    });

    test('a third device that pushes between the head check and the restore write is not written over', async () => {
        await damageAfter(2);
        gist.interveningQueue = [['vOther']];
        gist.revisions = { vOther: revision('{"other":1}') };
        // The head check sees this device's own write; the listing the write is made against sees another's
        gist.listingVersion = 'vThird';

        const result = await syncManager.push({ silent: true, unattended: true });

        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        expect(gist.writes).toHaveLength(1);
        expect(toasts.at(-1).message).not.toContain('untouched');
    });

    test('a restore that failed does not say the gist is untouched', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await damageAfter(2);
        gist.interveningQueue = [['vOther']];
        gist.revisions = { vOther: revision('{"other":1}') };
        // The restore's own write fails
        gist.writeHook = () => {
            if (gist.writes.length >= 1) throw new TypeError('write failed');
        };

        const result = await syncManager.push({ silent: true, unattended: true });
        error.mockRestore();

        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        expect(gist.writes).toHaveLength(1);
        expect(toasts.at(-1).message).not.toContain('untouched');
    });

    test('a restore that wrote keeps the record’s own wording', async () => {
        await damageAfter(2);
        gist.interveningQueue = [['vOther']];
        gist.revisions = { vOther: revision('{"other":1}') };

        await syncManager.push({ silent: true, unattended: true });

        expect(gist.writes).toHaveLength(2);
        expect(toasts.at(-1).message).toContain('untouched');
    });

    test('a second round that fails restores once, and the first round does not write over it', async () => {
        // Pass one and the first rewrite replaced a push each; the second rewrite finds the record damaged
        await damageAfter(4);
        gist.interveningQueue = [['vOther'], ['vOther2']];
        gist.revisions = { vOther: revision('{"other":1}'), vOther2: revision('{"other":2}') };

        const result = await syncManager.push({ silent: true, unattended: true });

        expect(result).toMatchObject({ ok: false, reason: 'store-unreadable' });
        expect(gist.writes).toHaveLength(3);
        expect(gist.writes[2].chunks.join('')).toBe('{"other":2}');
    });
});

describe('a merging pull whose push back is cancelled', () => {
    test('leaves the push owed, as a failed one does', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-01-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:what-we-pushed';
        gist.read = {
            manifest: { exportedAt: '2026-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}', bytes: 12 },
            payload: '{"remote":1}',
        };
        payload.merged = [{ store: 'settings', key: 'treasureTally_char', label: 'Treasure tally' }];
        dialog.answer = 'merge';
        // The trim dialog the push back raises, answered Cancel
        const push = vi
            .spyOn(syncManager, '_doPush')
            .mockResolvedValue({ ok: true, skipped: true, reason: 'cancelled' });

        const result = await syncManager.pull();
        push.mockRestore();

        expect(result).toMatchObject({ ok: true, pushedBack: false });
        expect(stored.map.toolasha_sync_lastHash).toMatch(/^unsettled:/);
    });
});

describe('noteFullRestore reports whether the marker was recorded', () => {
    const restoreOf = () => syncManager.noteFullRestore({ stores: { settings: { a: 1 } } }, ['settings']);

    test('a write that stored fewer keys than asked is not recorded', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { default: storageFake } = await import('../../core/storage.js');
        const put = vi.spyOn(storageFake, 'putAll').mockResolvedValue(0);
        try {
            expect(await restoreOf()).toBe(false);
        } finally {
            put.mockRestore();
            error.mockRestore();
        }
    });

    test('with sync off, a baseline that cannot be read costs nothing and is not reported', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        settings.values.sync_enabled = false;
        stored.unreadable.add('toolasha_sync_baseline');
        try {
            expect(await restoreOf()).toBe(true);
        } finally {
            warn.mockRestore();
        }
    });
});

describe('repairing a damaged record from the gist, through the manager', () => {
    const KEY = 'toolasha_collapsedGroups';
    const REGISTRY = 'toolasha_sync_externalKeys';
    const gistText = '{"remote":1}';
    /** A downloaded gist, optionally tagged for a game server */
    const remote = (server) => ({
        manifest: {
            exportedAt: '2027-02-01T00:00:00.000Z',
            chunks: 1,
            hash: `h:${gistText}`,
            ...(server ? { server } : {}),
        },
        payload: gistText,
    });
    const linked = () => {
        stored.map.toolasha_sync_gistId = 'abc';
    };

    beforeEach(() => {
        vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
        stored.damaged = [KEY];
        stored.map[KEY] = 'garbage';
        gist.read = remote();
        payload.gistRecord = () => ({ state: 'present', value: { a: 1 } });
        payload.learnGist = undefined;
        gist.readCalls = 0;
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        payload.gistRecord = undefined;
        payload.learnGist = undefined;
    });

    test('reads the linked gist, replaces the damaged record and holds back this page saving over it', async () => {
        linked();

        const result = await syncManager.repairDamagedRecord({ store: 'settings', key: KEY });

        expect(result).toMatchObject({ ok: true, action: 'replaced' });
        expect(stored.map[KEY]).toEqual({ a: 1 });
        expect(storageCalls).toContain(`finishRestore:${KEY}`);
        expect(gist.readCalls).toBe(1);
        // Nothing was pushed or pulled
        expect(gist.writes).toHaveLength(0);
        expect(payload.applyCalls).toBe(0);
    });

    describe("a repaired sessions record keeps this device's unpushed deletions", () => {
        const SESSIONS = 'enhancementTracker_sessions_12345';
        const GRAVES = 'enhancementTracker_sessionTombstones_12345';
        const at = (iso) => Date.parse(iso);

        beforeEach(() => {
            stored.damaged = [SESSIONS];
            stored.map[SESSIONS] = 'garbage';
            // The gist still holds S (deleted here, never pushed) and R (deleted here before the last push, restored
            // on another device since)
            payload.gistRecord = () => ({ state: 'present', value: { S: { startTime: 1 }, R: { startTime: 2 } } });
        });
        afterEach(() => {
            for (const key of [SESSIONS, GRAVES, 'toolasha_sync_lastPushedAt', 'toolasha_sync_lastSyncedAt']) {
                delete stored.map[key];
            }
        });

        test('a startup merge pull moved the last exchange past the deletion: its grave stays', async () => {
            linked();
            // This device pushed at 09:00, deleted S at 10:00 and closed; another device pushed at 11:00, and this
            // device's startup merge pull recorded that exchange without uploading anything
            stored.map.toolasha_sync_lastPushedAt = '2025-06-01T09:00:00.000Z';
            stored.map.toolasha_sync_lastSyncedAt = '2025-06-01T11:00:00.000Z';
            stored.map[GRAVES] = { S: at('2025-06-01T10:00:00.000Z'), R: at('2025-06-01T08:00:00.000Z') };

            const result = await syncManager.repairDamagedRecord({ store: 'settings', key: SESSIONS });

            expect(result).toMatchObject({ ok: true, action: 'replaced' });
            // S stays deleted; R, deleted before the last push, shows again
            expect(stored.map[GRAVES]).toEqual({ S: at('2025-06-01T10:00:00.000Z') });
        });

        test('never pushed from this device: every grave stays', async () => {
            linked();
            stored.map.toolasha_sync_lastSyncedAt = '2025-06-01T11:00:00.000Z';
            stored.map[GRAVES] = { S: at('2025-06-01T10:00:00.000Z'), R: at('2025-06-01T08:00:00.000Z') };

            const result = await syncManager.repairDamagedRecord({ store: 'settings', key: SESSIONS });

            expect(result.ok).toBe(true);
            expect(stored.map[GRAVES]).toEqual({
                S: at('2025-06-01T10:00:00.000Z'),
                R: at('2025-06-01T08:00:00.000Z'),
            });
        });
    });

    test('the other server’s gist is refused before anything is written', async () => {
        linked();
        gist.read = remote('live');

        const result = await syncManager.repairDamagedRecord({ store: 'settings', key: KEY });

        expect(result).toMatchObject({ ok: false, reason: 'other-server' });
        expect(stored.map[KEY]).toBe('garbage');
        expect(storageCalls.some((call) => call.startsWith('putIfDamaged'))).toBe(false);
    });

    test('an encrypted other-server gist is refused as that, not asked for a passphrase', async () => {
        linked();
        gist.read = remote('live');
        gist.read.manifest.encrypted = { salt: 's', iv: 'i' };

        expect(await syncManager.repairDamagedRecord({ store: 'settings', key: KEY })).toMatchObject({
            reason: 'other-server',
        });
    });

    test('with no gist linked the gist is never looked for, and nothing is written', async () => {
        const result = await syncManager.repairDamagedRecord({ store: 'settings', key: KEY });

        expect(result).toMatchObject({ ok: false, reason: 'no-gist' });
        expect(gist.readCalls).toBe(0);
        expect(gist.findServers).toEqual([]);
        expect(stored.map[KEY]).toBe('garbage');
    });

    test('with sync off there is nothing to read the gist with', async () => {
        linked();
        settings.values.sync_enabled = false;

        expect(await syncManager.repairDamagedRecord({ store: 'settings', key: KEY })).toMatchObject({
            ok: false,
            reason: 'not-linked',
        });
        expect(gist.readCalls).toBe(0);
    });

    test('a gist that cannot be downloaded writes nothing', async () => {
        linked();
        gist.readError = new FakeGistError('offline', 'You are offline.');

        const result = await syncManager.repairDamagedRecord({ store: 'settings', key: KEY });

        expect(result).toMatchObject({ ok: false, reason: 'gist-unreadable' });
        expect(stored.map[KEY]).toBe('garbage');
        gist.readError = null;
    });

    test('the key-prefix registry goes down the rebuild path, not the replace path', async () => {
        linked();
        stored.damaged = [REGISTRY];
        stored.map[REGISTRY] = 'garbage';
        payload.gistRecord = () => {
            throw new Error('the registry is not replaced from the gist as a plain key');
        };
        const learned = vi.fn(() => ({ ok: true }));
        payload.learnGist = learned;

        const result = await syncManager.repairDamagedRecord({ store: 'settings', key: REGISTRY });

        expect(learned).toHaveBeenCalledWith(gistText);
        expect(result).toMatchObject({ ok: true, action: 'rebuilt' });
        expect(storageCalls.some((call) => call.startsWith(`putIfDamaged:${REGISTRY}`))).toBe(true);
    });

    test('a gist link that moves while the gist downloads is not written under', async () => {
        linked();
        let release;
        gist.readWait = new Promise((resolve) => (release = resolve));
        const running = syncManager.repairDamagedRecord({ store: 'settings', key: KEY });
        await Promise.resolve();
        // The repair holds the sync lock: a gist change waits for it rather than interleaving
        expect(await syncManager.useGist('0123456789abcdef0123456789abcdef')).toMatchObject({ reason: 'busy' });
        // A link that moved by any other route is caught after the download
        stored.map.toolasha_sync_gistId = 'a-different-gist';
        release();

        const result = await running;
        gist.readWait = null;

        expect(result).toMatchObject({ ok: false, reason: 'link-changed' });
        expect(stored.map[KEY]).toBe('garbage');
        expect(storageCalls.some((call) => call.startsWith('putIfDamaged'))).toBe(false);
    });

    test('sync turned off while the gist downloads writes nothing', async () => {
        linked();
        let release;
        gist.readWait = new Promise((resolve) => (release = resolve));
        const running = syncManager.repairDamagedRecord({ store: 'settings', key: KEY });
        await Promise.resolve();
        settings.values.sync_enabled = false;
        release();

        const result = await running;
        gist.readWait = null;

        expect(result).toMatchObject({ ok: false, reason: 'link-changed' });
        expect(stored.map[KEY]).toBe('garbage');
    });

    test('the lock is released after a repair, so a sync can run again', async () => {
        linked();
        await syncManager.repairDamagedRecord({ store: 'settings', key: KEY });
        expect(syncManager.busy).toBe(false);
    });

    test('a running sync stands the repair down', async () => {
        linked();
        syncManager.busy = 1;
        try {
            expect(await syncManager.repairDamagedRecord({ store: 'settings', key: KEY })).toMatchObject({
                ok: false,
                reason: 'busy',
            });
        } finally {
            syncManager.busy = false;
        }
        expect(stored.map[KEY]).toBe('garbage');
    });
});

describe("the interval pull after this device's own push", () => {
    // GitHub's write answers with an ETag no later GET matches: the conditional read against it never got a 304
    const FILES = { 'toolasha-sync.json': 120, 'toolasha-data-000.json': 900000 };
    const remote = (exportedAt, body = '{"remote":1}') => ({
        manifest: { exportedAt, chunks: 1, hash: `h:${body}`, bytes: body.length },
        payload: body,
    });

    /** This device pushes, and the write's own response names its version `vMine` */
    async function pushOwn() {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        payload.text = '{"local":2}';
        gist.remoteEtag = 'W/"get1"';
        gist.remoteFiles = FILES;
        gist.writeEtag = 'W/"write1"';
        gist.writeFiles = FILES;
        gist.writeVersion = 'vMine';
        if (gist.versionFromWrite === undefined) gist.versionFromWrite = true;
        expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({ ok: true });
        // A read of the gist now: this device's push, at another ETag than the write's
        gist.read = remote(stored.map.toolasha_sync_lastSyncedAt, '{"local":2}');
        gist.readCalls = 0;
        gist.readOptions = [];
        gist.headReads = 0;
        payload.retries = 0;
    }

    test('downloads nothing while the head is still that push, and settles as not modified', async () => {
        await pushOwn();
        expect(stored.map.toolasha_sync_gistVersion).toMatchObject({ version: 'vMine', fromWrite: true });

        expect(await syncManager.pull({ silent: true })).toMatchObject({ ok: true, reason: 'not-modified' });
        expect(gist.readCalls).toBe(0);
        expect(gist.headReads).toBe(1);
        // As a 304 does: owed deletes retried, nothing applied, the version record left as the push wrote it
        expect(payload.retries).toBe(1);
        expect(payload.applyCalls).toBe(0);
        expect(stored.map.toolasha_sync_gistVersion).toMatchObject({ version: 'vMine', fromWrite: true });
    });

    test("another device's push since is downloaded and applied as before", async () => {
        await pushOwn();
        gist.headVersion = 'vOther';
        gist.remoteEtag = 'W/"get2"';
        gist.read = remote('2099-03-01T00:00:00.000Z');

        expect(await syncManager.pull({ silent: true })).toMatchObject({ ok: true });
        expect(gist.headReads).toBe(1);
        expect(gist.readCalls).toBe(1);
        expect(payload.applyCalls).toBe(1);
        // Remembered as a read's record: the next pull asks with its ETag, not the head
        expect(stored.map.toolasha_sync_gistVersion).toMatchObject({ etag: 'W/"get2"', current: true });
        expect(stored.map.toolasha_sync_gistVersion.fromWrite).toBeUndefined();
    });

    test("another device's push that stands down on a conflict is still downloaded", async () => {
        await pushOwn();
        gist.headVersion = 'vOther';
        gist.remoteEtag = 'W/"get2"';
        gist.read = remote('2099-03-01T00:00:00.000Z');
        payload.text = '{"local":3}';

        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'conflict' });
        expect(gist.readCalls).toBe(1);
    });

    test('a head that cannot be read downloads as before', async () => {
        await pushOwn();
        gist.lastWriteVersion = undefined;

        await syncManager.pull({ silent: true });
        expect(gist.headReads).toBe(1);
        expect(gist.readCalls).toBe(1);
    });

    test('a version the write only read back afterwards is never taken for its own', async () => {
        // The write's response carried no history, and a second listing named the version: it may already
        // be another device's later write
        gist.versionFromWrite = false;
        await pushOwn();
        expect(stored.map.toolasha_sync_gistVersion.fromWrite).toBeUndefined();

        await syncManager.pull({ silent: true });
        expect(gist.headReads).toBe(0);
        expect(gist.readCalls).toBe(1);
    });

    test("a record whose version is not the last push's (another tab's or an older one) downloads", async () => {
        await pushOwn();
        stored.map.toolasha_sync_lastPushedVersion = 'vEarlier';

        await syncManager.pull({ silent: true });
        expect(gist.headReads).toBe(0);
        expect(gist.readCalls).toBe(1);
    });

    test('a pressed pull still downloads', async () => {
        await pushOwn();
        await syncManager.pull();
        expect(gist.headReads).toBe(0);
        expect(gist.readCalls).toBe(1);
    });
});

describe('the upload held for the next merge', () => {
    const FILES = { 'toolasha-sync.json': 120, 'toolasha-data-000.json': 900000 };
    /** Change a setting and tell its listeners, as config does */
    const change = async (key, value) => {
        settings.values[key] = value;
        for (const callback of [...(settings.listeners[key] || [])]) await callback(value);
    };
    const held = () => ({ gistId: 'abc', version: 'vMine', manifest: { chunks: 1 }, chunks: ['x'], server: 'live' });

    afterEach(() => {
        syncManager.cleanup();
        settings.values.sync_enabled = true;
        settings.values.sync_token = 'ghp_secret';
        delete settings.values.sync_passphrase;
        character.id = 'char-A';
    });

    test('turning sync off lets it go; turning it on does not', async () => {
        await syncManager.initialize();
        syncManager.heldUpload = held();
        await change('sync_enabled', true);
        expect(syncManager.heldUpload).not.toBeNull();
        await change('sync_enabled', false);
        expect(syncManager.heldUpload).toBeNull();
    });

    test('a new token or passphrase lets it go', async () => {
        await syncManager.initialize();
        syncManager.heldUpload = held();
        await change('sync_token', 'ghp_other');
        expect(syncManager.heldUpload).toBeNull();
        syncManager.heldUpload = held();
        await change('sync_passphrase', 'pw');
        expect(syncManager.heldUpload).toBeNull();
    });

    test('a character switch lets it go; a reload of the same character does not', async () => {
        syncManager._noteCharacter();
        syncManager.heldUpload = held();
        syncManager._noteCharacter();
        expect(syncManager.heldUpload).not.toBeNull();
        character.id = 'char-B';
        syncManager._noteCharacter();
        expect(syncManager.heldUpload).toBeNull();
    });

    test('another gist, or none, lets it go', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        syncManager.heldUpload = held();
        await syncManager.forgetGist();
        expect(syncManager.heldUpload).toBeNull();
        syncManager.heldUpload = held();
        await syncManager.startNewGist();
        expect(syncManager.heldUpload).toBeNull();
    });

    test('teardown lets it go', async () => {
        await syncManager.initialize();
        syncManager.heldUpload = held();
        syncManager.cleanup();
        expect(syncManager.heldUpload).toBeNull();
    });

    test('a pull that downloads lets it go; one the head settles keeps it', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        stored.map.toolasha_sync_lastPushedVersion = 'vMine';
        stored.map.toolasha_sync_gistVersion = {
            gistId: 'abc',
            etag: 'W/"write1"',
            files: FILES,
            current: true,
            syncSeq: null,
            encrypted: false,
            server: null,
            version: 'vMine',
            fromWrite: true,
        };
        gist.read = {
            manifest: { exportedAt: '2026-02-01T00:00:00.000Z', chunks: 1, hash: 'h:{"remote":1}', bytes: 12 },
            payload: '{"remote":1}',
        };
        gist.remoteEtag = 'W/"get1"';
        gist.remoteFiles = FILES;
        gist.headVersion = 'vMine';
        syncManager.heldUpload = held();
        expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'not-modified' });
        expect(syncManager.heldUpload).not.toBeNull();

        gist.headVersion = 'vOther';
        await syncManager.pull({ silent: true });
        expect(gist.readCalls).toBe(1);
        expect(syncManager.heldUpload).toBeNull();
    });

    test('a write that cannot name its own version lets it go', async () => {
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = '2026-02-01T00:00:00.000Z';
        payload.text = '{"local":2}';
        syncManager.heldUpload = held();
        await syncManager.push({ silent: true, unattended: true });
        expect(gist.writes).toHaveLength(1);
        expect(syncManager.heldUpload).toBeNull();
    });
});

describe('what the player is told about a sync that fails and recovers', () => {
    const AT = '2026-02-01T00:00:00.000Z';
    const LATER = '2026-03-01T00:00:00.000Z';
    const when = (iso) => new Date(iso).toLocaleString();
    const remote = (exportedAt, body = '{"remote":1}') => ({
        manifest: { exportedAt, chunks: 1, hash: `h:${body}`, bytes: body.length },
        payload: body,
    });
    let edits;
    const quietPush = () => {
        payload.text = `{"local":${(edits += 1)}}`;
        return syncManager.push({ silent: true, unattended: true });
    };
    const quietPull = () => syncManager.pull({ silent: true });
    const status = () => syncManager.describeStatus();

    beforeEach(() => {
        edits = 100;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        stored.map.toolasha_sync_gistId = 'abc';
        stored.map.toolasha_sync_lastSyncedAt = AT;
        stored.map.toolasha_sync_lastHash = 'h:{"local":1}';
        gist.read = remote(AT);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    describe('the status line', () => {
        test('says when the last push and the last pull worked', async () => {
            await quietPush();
            const pushedAt = stored.map.toolasha_sync_lastPushedAt;
            expect(await status()).toBe(`Last successful push: ${when(pushedAt)}. No pull since this page loaded.`);
            await quietPull();
            expect(await status()).toBe(
                `Last successful push: ${when(pushedAt)}. Last successful pull: ${when(syncManager.lastPullAt)}.`
            );
        });

        test('a sync that was taken over does not report its failure over the newer success', async () => {
            let finishStuck;
            const stuck = syncManager._run(
                'push',
                true,
                () => new Promise((resolve) => (finishStuck = () => resolve({ ok: false, reason: 'behind' })))
            );
            await vi.waitFor(() => expect(finishStuck).toBeTypeOf('function'));
            syncManager.busySince = Date.now() - 6 * 60 * 1000;
            await syncManager._run('push', true, async () => ({ ok: true }));

            finishStuck();
            await stuck;

            expect(await status()).not.toContain('failed');
        });

        test('does not say no pull ran while a reload is owed for one', async () => {
            await quietPush();
            gist.read = remote(LATER);
            payload.complete = false;
            payload.failed = [{ store: 'marketplace', expected: 1, written: 0 }];
            await quietPull();
            payload.complete = true;
            payload.failed = [];

            expect(await status()).toContain('could not be saved');
            expect(await status()).not.toContain('No pull since');
        });

        test('a push that failed is named with its reason, until one works', async () => {
            gist.writeError = new FakeGistError('http', 'GitHub is having trouble (HTTP 502). Try again later.');
            await quietPush();
            expect(await status()).toMatch(/The last push failed \(.+\): GitHub is having trouble \(HTTP 502\)\.$/);

            // Nothing to send, a pull that worked: neither says a push works
            stored.map.toolasha_sync_lastHash = `h:${payload.text}`;
            expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({ reason: 'unchanged' });
            await quietPull();
            expect(await status()).toContain('The last push failed');

            gist.writeError = null;
            await quietPush();
            expect(await status()).not.toContain('failed');
        });

        test('a push that stopped without a toast is named too', async () => {
            stored.map.toolasha_sync_unapplied = { since: AT };
            gist.readError = new FakeGistError('passphrase', 'No sync passphrase is set here. Enter it.');
            expect(await quietPush()).toMatchObject({ ok: false, reason: 'passphrase' });
            expect(toasts).toHaveLength(0);
            expect(await status()).toContain('No sync passphrase is set here.');
            gist.readError = null;
            payload.mergeThrows = new Error('newer format');
            await quietPush();
            expect(await status()).toContain("The gist could not be merged with this device's data.");
        });

        test('a pull that failed is named, and never with the gist id', async () => {
            const id = 'abcdef0123456789abcdef0123456789';
            gist.readError = new FakeGistError('parse', `The manifest in gist ${id} is not one this script wrote.`);
            await quietPull();
            expect(await status()).toContain('): The manifest in the gist is not one this script wrote.');
            gist.readError = new FakeGistError('parse', `The manifest is not valid JSON (gist ${id}). Push again.`);
            await quietPull();
            expect(await status()).toMatch(/The last pull failed \(.+\): The manifest is not valid JSON\.$/);
        });

        test('a merging pull whose push back failed is a failed push, not a failed pull', async () => {
            gist.read = remote(LATER);
            payload.text = '{"local":2}';
            dialog.answer = 'merge';
            gist.writeError = new FakeGistError('offline', 'Could not reach GitHub.');
            await syncManager.pull();
            expect(await status()).toContain('Last successful pull: ');
            expect(await status()).toContain('The last push failed');
            expect(await status()).not.toContain('The last pull failed');
        });

        test('says pushes are paused while records are held back', async () => {
            stored.map.toolasha_sync_mergeHeld = { exportedAt: AT, hash: 'h' };
            expect(await status()).toContain('Pushes are paused until a pull brings in the records still waiting.');
        });

        test('a record that cannot be read is not "no gist yet"', async () => {
            stored.unreadable.add('toolasha_sync_gistId');
            expect(await status()).toBe('The sync status could not be read just now.');
        });

        test('a failure of the gist just unlinked is not said of the next one', async () => {
            gist.readError = new FakeGistError('parse', 'The gist is corrupted.');
            await quietPull();
            await syncManager.forgetGist();
            expect(await status()).toBe('Ready. No gist yet \u2014 press Push to find or create one.');
        });
    });

    describe('a rate limit', () => {
        const MINUTE = 60 * 1000;
        let tab;

        /** The real schedule, in the one tab that runs it */
        const openTab = async () => {
            vi.useFakeTimers();
            vi.stubGlobal('navigator', {});
            settings.values.sync_auto = true;
            tab = new SyncManager();
            await tab.initialize();
        };
        const limit = (minutes) =>
            new FakeGistError('rate-limit', 'GitHub is rate-limiting this token. Try again later.', {
                resetAt: minutes === null ? null : new Date(Date.now() + minutes * MINUTE),
            });

        afterEach(() => tab.cleanup());

        test('the schedule waits until GitHub said, a pressed button does not', async () => {
            await openTab();
            await vi.advanceTimersByTimeAsync(5 * MINUTE);
            gist.readError = limit(40);
            await tab.pull();
            const reads = gist.readCalls;
            expect(await tab.describeStatus()).toContain(
                `Automatic sync waits until ${gist.readError.resetAt.toLocaleTimeString()}, when GitHub's limit lifts.`
            );

            await vi.advanceTimersByTimeAsync(39 * MINUTE);
            expect(gist.readCalls).toBe(reads);
            // A push that runs builds first; its compression does not follow the fake clock, so its write is not waited for
            expect(payload.builtScopes).toHaveLength(0);

            await tab.pull();
            expect(gist.readCalls).toBe(reads + 1);

            // Lifted: the next ticks try again by themselves
            gist.readError = null;
            await vi.advanceTimersByTimeAsync(20 * MINUTE);
            expect(gist.readCalls).toBeGreaterThan(reads + 1);
            expect(payload.builtScopes.length).toBeGreaterThan(0);
            expect(await tab.describeStatus()).not.toContain('waits until');
        });

        test('one seen by a push that could not list the gist holds the schedule too', async () => {
            await openTab();
            await vi.advanceTimersByTimeAsync(5 * MINUTE);
            payload.text = '{"local":2}';
            gist.writeError = new FakeGistError('unlisted', 'It could not be listed.', limit(40));
            gist.writeError.kind = 'unlisted';
            await tab.push({ silent: true, unattended: true });
            const reads = gist.readCalls;
            await vi.advanceTimersByTimeAsync(39 * MINUTE);
            expect(payload.builtScopes).toHaveLength(1);
            expect(gist.readCalls).toBe(reads);
        });

        test.each([
            ['no time given', null],
            ['a time already past', -5],
        ])('%s: the schedule goes on as before', async (_name, minutes) => {
            await openTab();
            await vi.advanceTimersByTimeAsync(5 * MINUTE);
            gist.readError = limit(minutes);
            await tab.pull();
            const reads = gist.readCalls;
            await vi.advanceTimersByTimeAsync(15 * MINUTE);
            expect(gist.readCalls).toBeGreaterThan(reads);
        });

        test('a clock set back, a new token or a sync that works ends the wait', async () => {
            await openTab();
            gist.readError = limit(40);
            await tab.pull();
            expect(tab._rateLimitStands()).toBe(true);
            vi.setSystemTime(Date.now() - 24 * 60 * MINUTE);
            expect(tab._rateLimitStands()).toBe(false);

            await tab.pull();
            gist.readError = limit(40);
            await tab.pull();
            for (const callback of settings.listeners.sync_token) await callback();
            expect(tab._rateLimitStands()).toBe(false);

            await tab.pull();
            expect(tab._rateLimitStands()).toBe(true);
            gist.readError = null;
            await tab.pull();
            expect(tab._rateLimitStands()).toBe(false);
        });
    });

    describe('a pull that did not apply whole', () => {
        const UNSAVED = /Some of a download could not be saved on this device \(.+\), so reload the page\.$/;

        beforeEach(() => {
            gist.read = remote(LATER);
            payload.complete = false;
            payload.failed = [{ store: 'xpHistory' }];
            payload.latched = 0;
        });

        test('is said once by the automatic pulls until it changes or clears', async () => {
            for (let tick = 0; tick < 3; tick += 1) await quietPull();
            expect(toasts).toHaveLength(1);
            expect(reloadPrompts).toHaveLength(1);

            payload.failed = [{ store: 'xpHistory' }, { store: 'marketplace' }];
            for (let tick = 0; tick < 2; tick += 1) await quietPull();
            expect(toasts).toHaveLength(2);

            // A pressed one always answers
            await syncManager.pull();
            expect(toasts).toHaveLength(3);
            expect(await status()).toMatch(UNSAVED);

            payload.complete = true;
            payload.expected = { settings: 0 };
            await quietPull();
            // The writes that fell short can still land: the reload is owed whatever a later pull says
            expect(toasts.some((toast) => toast.dismissed)).toBe(false);

            stored.map.toolasha_sync_lastHash = `h:${payload.text}`;
            gist.read = remote('2026-04-01T00:00:00.000Z', '{"remote":2}');
            payload.complete = false;
            await quietPull();
            expect(toasts).toHaveLength(4);
        });

        test('is not over because the gist has not moved since', async () => {
            // Both sides moved: the interval pull notes the version and leaves it
            gist.remoteEtag = 'W/"e1"';
            gist.remoteFiles = { 'toolasha-sync.json': 120 };
            payload.text = '{"local":2}';
            expect(await quietPull()).toMatchObject({ reason: 'conflict' });
            dialog.answer = 'pull';
            expect(await syncManager.pull()).toMatchObject({ reason: 'incomplete-apply' });

            expect(await quietPull()).toMatchObject({ reason: 'not-modified' });
            expect(toasts).toHaveLength(1);
            expect(toasts[0].dismissed).toBeUndefined();
            expect(await status()).toMatch(UNSAVED);
        });

        test('whose timed-out write lands late still asks for the reload once a pull finds nothing to do', async () => {
            await quietPull();
            const failedAt = await status();
            expect(failedAt).toMatch(UNSAVED);

            // The write landed after all: storage now equals the gist, and the retry has nothing to write
            payload.complete = true;
            payload.failed = [];
            payload.expected = { xpHistory: 0 };
            expect(await quietPull()).toMatchObject({ ok: true, reason: 'wrote-nothing' });
            expect(toasts).toHaveLength(1);
            expect(toasts[0].dismissed).toBeUndefined();
            expect(await status()).toMatch(UNSAVED);
            expect(await status()).not.toContain('Last successful pull');

            // Nor does an outage that comes and goes, or letting the gist go, end what only a reload does
            gist.readError = new FakeGistError('http', 'GitHub is having trouble (HTTP 502).');
            await syncManager.pull();
            gist.readError = null;
            await syncManager.pull();
            await syncManager.forgetGist();
            expect(toasts[0].dismissed).toBeUndefined();
            expect(await status()).toMatch(UNSAVED);
        });

        test('that left something needing a reload is said each time, and stays up', async () => {
            payload.latched = 1;
            await quietPull();
            await quietPull();
            expect(toasts).toHaveLength(2);
            expect(reloadPrompts.map((prompt) => prompt.kind)).toEqual(['data-changed', 'data-changed']);

            payload.complete = true;
            payload.expected = { settings: 0 };
            await quietPull();
            expect(toasts.some((toast) => toast.dismissed)).toBe(false);
        });

        test('one that could not even be marked is said once', async () => {
            stored.failPutAllKey = 'toolasha_sync_applyEpoch';
            for (let tick = 0; tick < 3; tick += 1) await quietPull();
            expect(toasts).toHaveLength(1);
            expect(toasts[0].message).toContain('Nothing was applied');
            expect(await status()).toContain('The last pull failed');

            // Only sync's own mark was written, so a pull that works is the end of it
            stored.failPutAllKey = null;
            payload.complete = true;
            payload.failed = [];
            payload.expected = { settings: 0 };
            await quietPull();
            expect(toasts[0].dismissed).toBe(true);
            expect(await status()).toContain('Last successful pull');
            expect(await status()).not.toContain('could not be saved');
        });
    });

    describe('records a pull held back', () => {
        const xp = { store: 'xpHistory', key: 'xp_1', label: 'Skill XP history' };
        const market = { store: 'marketplace', key: 'm_1', label: 'market history' };

        beforeEach(() => {
            gist.read = remote(LATER);
            payload.latched = 0;
            payload.mergeHeld = [xp, market];
        });

        test('are said once by the automatic pulls that retry them, and a new set again', async () => {
            await quietPull();
            payload.mergeHeld = [market, xp];
            for (let tick = 0; tick < 2; tick += 1) expect(await quietPull()).toMatchObject({ ok: true });
            expect(payload.applyCalls).toBe(3);
            expect(toasts).toHaveLength(1);

            payload.mergeHeld = [{ ...xp, key: 'xp_2' }, market];
            for (let tick = 0; tick < 2; tick += 1) await quietPull();
            expect(toasts).toHaveLength(2);

            // Landed, then held again
            payload.mergeHeld = [];
            await quietPull();
            stored.map.toolasha_sync_lastHash = `h:${payload.text}`;
            gist.read = remote('2026-04-01T00:00:00.000Z', '{"remote":2}');
            payload.mergeHeld = [{ ...xp, key: 'xp_2' }, market];
            await quietPull();
            expect(toasts).toHaveLength(3);
        });

        test('are said with a reload that is owed, however often', async () => {
            payload.latched = 1;
            await quietPull();
            await quietPull();
            expect(toasts).toHaveLength(2);
            expect(toasts[1].message).toContain('Reload now');
        });
    });

    describe('a pull answered with "Keep this device and push"', () => {
        beforeEach(async () => {
            gist.readError = new FakeGistError('http', 'GitHub is having trouble (HTTP 502).');
            await quietPull();
            gist.readError = null;
            gist.read = remote(LATER);
            payload.text = '{"local":2}';
            dialog.answer = 'push';
        });

        test('is a push that worked, not a pull', async () => {
            gist.writeError = new FakeGistError('http', 'GitHub rejected the gist.');
            await syncManager.push();
            gist.writeError = null;

            expect(await syncManager.pull()).toMatchObject({ ok: true });
            expect(gist.writes).toHaveLength(1);
            expect(syncManager.lastPullAt).toBeNull();
            expect(await status()).toContain('The last pull failed');
            expect(await status()).not.toContain('The last push failed');
            expect(toasts[0].dismissed).toBeUndefined();
            expect(toasts[1].dismissed).toBe(true);
        });

        test('is a failed push when it could not go up', async () => {
            gist.writeError = new FakeGistError('offline', 'Could not reach GitHub.');
            await syncManager.pull();
            expect(await status()).toContain('): Could not reach GitHub.');
            expect(await status()).toMatch(/The last push failed .*The last pull failed .*HTTP 502/);
        });
    });

    describe('letting the gist go', () => {
        test('takes down what was said of it, and keeps what is not about it', async () => {
            const kinds = ['parse', 'wrong-server', 'passphrase', 'ambiguous', 'auth'];
            for (const kind of kinds) {
                gist.readError = new FakeGistError(kind, `It failed: ${kind}.`);
                await quietPull();
            }
            stored.map.toolasha_sync_mergeHeld = { exportedAt: AT, hash: 'h' };
            await syncManager.push();
            stored.map.toolasha_sync_mergeHeld = null;
            // A download that fell short, then a damaged record
            gist.readError = null;
            gist.read = remote(LATER);
            payload.complete = false;
            payload.latched = 0;
            await quietPull();
            stored.unreadable.add('toolasha_sync_baseline');
            stored.damaged.push('toolasha_sync_baseline');
            await quietPull();
            expect(toasts).toHaveLength(8);

            expect(await syncManager.forgetGist()).toMatchObject({ ok: true });
            expect(toasts.map((toast) => Boolean(toast.dismissed))).toEqual([
                ...[true, true, true, true, false],
                true,
                ...[false, false],
            ]);
        });

        test('a gist that is gone leaves its own notice up', async () => {
            gist.readError = new FakeGistError('parse', 'It is corrupted.');
            await quietPull();
            gist.readError = new FakeGistError('not-found', 'That gist no longer exists.');
            await quietPull();
            expect(toasts.map((toast) => Boolean(toast.dismissed))).toEqual([true, false]);
        });
    });

    describe('when that half works again', () => {
        test.each(['parse', 'ambiguous', 'wrong-server'])(
            'a %s notice comes down, and a second one is said',
            async (kind) => {
                const failure = new FakeGistError(kind, 'It did not work.');
                gist.readError = failure;
                for (let tick = 0; tick < 3; tick += 1) await quietPull();
                expect(toasts).toHaveLength(1);
                expect(toasts[0].dismissed).toBeUndefined();

                gist.readError = null;
                await quietPull();
                expect(toasts[0].dismissed).toBe(true);

                gist.readError = failure;
                for (let tick = 0; tick < 3; tick += 1) await quietPull();
                expect(toasts).toHaveLength(2);
            }
        );

        test('its failure toasts come down, the other half\u2019s stay', async () => {
            gist.writeError = new FakeGistError('auth', 'GitHub let this token read the gist but not write it.');
            await quietPush();
            await syncManager.push();
            stored.map.toolasha_sync_lastHash = `h:${payload.text}`;
            await quietPull();
            expect(await syncManager.push({ silent: true, unattended: true })).toMatchObject({ reason: 'unchanged' });
            expect(toasts.map((toast) => Boolean(toast.dismissed))).toEqual([false, false]);
            await quietPush();
            expect(toasts).toHaveLength(2);

            gist.writeError = null;
            await quietPush();
            expect(toasts.map((toast) => toast.dismissed)).toEqual([true, true]);
        });

        test('a damaged record\u2019s notice stays through a pull that read little, until a push goes up', async () => {
            stored.unreadable.add('toolasha_sync_baseline');
            stored.damaged.push('toolasha_sync_baseline');
            gist.read = remote(LATER);
            await quietPull();
            expect(toasts).toHaveLength(1);
            gist.read = remote(AT);
            expect(await quietPull()).toMatchObject({ reason: 'not-newer' });
            expect(toasts[0].dismissed).toBeUndefined();

            stored.unreadable.clear();
            stored.damaged = [];
            await quietPush();
            expect(toasts[0].dismissed).toBe(true);
        });

        test('the pressed push that was paused stops saying so once a push goes up', async () => {
            stored.map.toolasha_sync_mergeHeld = { exportedAt: AT, hash: 'h' };
            await syncManager.push();
            expect(toasts[0].message).toContain('Sync push paused');
            stored.map.toolasha_sync_mergeHeld = null;
            await quietPush();
            expect(toasts[0].dismissed).toBe(true);
        });
    });
});
