/**
 * A split write that replaced another device's push, through the real gist client and the real manager's
 * restore: the intervening push deleted parts the write reused, the write repaired them, and the replaced push
 * (sealed with a passphrase this device does not have) must still be put back. Only GitHub (a fake that keeps
 * history and blob-pinned raw URLs), storage, the socket and the toast are fakes.
 *
 * Worst failure: the other device's push left overwritten in the gist, its data only in history. Mild: an
 * extra write.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

/** The device's sync settings, and its bookkeeping records (what storage holds under the settings store) */
const device = vi.hoisted(() => ({ settings: {}, records: new Map(), localText: '', failFolds: 0 }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => device.settings[key] ?? fallback,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
// This device's payload, as `buildPayloadJSON` would build it; everything else in the payload module is real
// `failFolds`: that many upload merges throw first, as a fold that breaks does
vi.mock('./sync-payload.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        buildPayloadJSON: async () => device.localText,
        mergeForUploadSliced: async (...args) => {
            if (device.failFolds > 0) {
                device.failFolds -= 1;
                throw new Error('fold broke');
            }
            return real.mergeForUploadSliced(...args);
        },
    };
});
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _name, fallback = null) => (device.records.has(key) ? device.records.get(key) : fallback),
        set: async (key, value) => {
            device.records.set(key, value);
            return true;
        },
        setMany: async (entries) => {
            for (const [key, value] of Object.entries(entries)) device.records.set(key, value);
            return true;
        },
        delete: async (key) => device.records.delete(key),
        getJSON: async (key, _name, fallback = null) => (device.records.has(key) ? device.records.get(key) : fallback),
        setJSON: async (key, value) => {
            device.records.set(key, value);
            return true;
        },
        tryGet: async (key) =>
            device.records.has(key) ? { found: true, value: device.records.get(key) } : { found: false, value: null },
        tryGetMany: async (keys) =>
            new Map(
                keys.map((key) => [
                    key,
                    device.records.has(key)
                        ? { found: true, value: device.records.get(key) }
                        : { found: false, value: null },
                ])
            ),
        putAll: async (_store, entries) => {
            for (const [key, value] of Object.entries(entries)) device.records.set(key, value);
            return Object.keys(entries).length;
        },
        parseJSON: (raw, _key, fallback) => raw ?? fallback,
        listStores: async () => ['settings'],
        getAll: async () => ({}),
        getAllKeys: async () => [],
        tryGetAllKeys: async () => [],
        flushAll: async () => {},
        isRestorePending: () => false,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../utils/toast.js', () => ({ showToast: () => {} }));

const {
    MANIFEST_FILE,
    clearRawFileCache,
    rawCacheForTests,
    readSyncGist,
    resetTransportForTests,
    writeSyncGist,
    chunkPayload,
} = await import('./gist-client.js');
const { createSplitSource } = await import('./sync-split.js');
const { clearSplitKeys, encryptBytes } = await import('./sync-crypto.js');
const { gzipText } = await import('./sync-compress.js');
const { contentHash } = await import('./sync-payload.js');
const { isPartFileName } = await import('./sync-layout.js');
const { default: syncManager } = await import('./sync-manager.js');

// The real key derivation at a thousandth of its rounds, which took 14 of this file's 17 seconds. A share and not one
// fixed number, so two keys made with different round counts still differ
for (const name of ['deriveKey', 'deriveBits']) {
    const { subtle } = globalThis.crypto;
    const real = subtle[name].bind(subtle);
    subtle[name] = (how, ...rest) =>
        real(how.name === 'PBKDF2' ? { ...how, iterations: Math.ceil(how.iterations / 1000) } : how, ...rest);
}

const GIST = 'g1';
const RAW_HOST = 'https://gist.githubusercontent.com/someone/g1/raw';
let gist;

async function commit(changes) {
    const next = new Map(gist.files);
    for (const [name, change] of Object.entries(changes)) {
        if (change === null) {
            next.delete(name);
        } else {
            const sha = await rawCacheForTests.blobHash(change.content);
            gist.blobs.set(sha, change.content);
            next.set(name, { content: change.content, sha });
        }
    }
    gist.files = next;
    const version = `v${(gist.counter += 1).toString().padStart(4, '0')}`;
    gist.history.unshift(version);
    // GitHub's clock, which a test may set apart from the devices' own
    gist.times.set(version, new Date(gist.clock ?? Date.now()).toISOString());
    gist.revisions.set(version, new Map(next));
}

function gistBody(files, history) {
    const out = {};
    for (const name of [...files.keys()].sort()) {
        const file = files.get(name);
        // A small gist's answer carries its manifest (`inlineManifest`); a large one's leaves it out
        const inline = Boolean(gist?.inlineManifest) && name === MANIFEST_FILE;
        out[name] = {
            filename: name,
            size: new TextEncoder().encode(file.content).length,
            // A large gist's answer: every file left out, read by its pinned raw URL
            truncated: !inline,
            content: inline ? file.content : '',
            raw_url: `${RAW_HOST}/${file.sha}/${name}`,
        };
    }
    return {
        id: GIST,
        description: 'Toolasha sync',
        files: out,
        history: history.map((version) => ({ version, committed_at: gist.times.get(version) })),
    };
}

async function route(url, init = {}) {
    const method = init.method || 'GET';
    if (url.startsWith(RAW_HOST)) {
        // The next downloads of the manifest fail, as GitHub's file host failing for a moment
        if (gist.failRawManifest > 0 && url.endsWith(`/${MANIFEST_FILE}`)) {
            gist.failRawManifest -= 1;
            return { status: 500, body: 'Server Error' };
        }
        const text = gist.blobs.get(url.slice(RAW_HOST.length).split('/')[1]);
        return text === undefined ? { status: 404, body: 'Not Found' } : { status: 200, body: text };
    }
    const path = url.replace('https://api.github.com', '');
    if (path.startsWith(`/gists/${GIST}/commits`)) {
        const perPage = Number(/[?&]per_page=(\d+)/.exec(path)?.[1] ?? 30);
        const body = gist.history
            .slice(0, perPage)
            .map((version) => ({ version, committed_at: gist.times.get(version) }));
        return { status: 200, body };
    }
    const revision = /^\/gists\/g1\/(v\d+)$/.exec(path);
    if (revision && gist.failRevisions.has(revision[1])) return { status: 500, body: { message: 'Server Error' } };
    if (revision) {
        const at = gist.history.indexOf(revision[1]);
        return { status: 200, body: gistBody(gist.revisions.get(revision[1]), gist.history.slice(at)) };
    }
    if (path === `/gists/${GIST}` && method === 'GET') {
        return { status: 200, body: gistBody(gist.files, gist.history), headers: { etag: `W/"${gist.history[0]}"` } };
    }
    if (path === `/gists/${GIST}` && method === 'PATCH') {
        // A token that may read this gist and not write it
        if (gist.readOnly) return { status: 404, body: { message: 'Not Found' } };
        const body = JSON.parse(init.body);
        if (gist.beforePatch) {
            const hook = gist.beforePatch;
            gist.beforePatch = null;
            await hook();
        }
        // A part repair (no manifest in it), with another device's write in flight around it
        if (gist.onRepair && !Object.hasOwn(body.files, MANIFEST_FILE)) {
            const hook = gist.onRepair;
            gist.onRepair = null;
            await hook();
        }
        // A manifest write held until the commit in progress lands
        if (gist.holdManifestWrite && Object.hasOwn(body.files, MANIFEST_FILE)) {
            const hold = gist.holdManifestWrite;
            gist.holdManifestWrite = null;
            hold.arrived();
            await hold.released;
        }
        gist.patches += 1;
        // A write that never lands: the network, a closed tab
        if (gist.failPatch === gist.patches) return { status: 500, body: { message: 'Server Error' } };
        await commit(body.files);
        const answer = gistBody(gist.files, gist.history);
        if (gist.afterCommit) {
            const after = gist.afterCommit;
            gist.afterCommit = null;
            await after();
        }
        return { status: 200, body: answer, headers: { etag: `W/"w-${gist.counter}"` } };
    }
    throw new Error(`Unexpected request ${method} ${url}`);
}

beforeEach(() => {
    gist = {
        files: new Map(),
        blobs: new Map(),
        revisions: new Map(),
        history: [],
        counter: 0,
        beforePatch: null,
        patches: 0,
        failPatch: 0,
        onRepair: null,
        holdManifestWrite: null,
        afterCommit: null,
        failRevisions: new Set(),
        failRawManifest: 0,
        times: new Map(),
        clock: null,
    };
    device.settings = {};
    device.records = new Map();
    device.localText = '';
    resetTransportForTests();
    clearRawFileCache();
    clearSplitKeys();
    vi.stubGlobal('fetch', async (url, init) => {
        const answer = await route(url, init);
        return {
            status: answer.status,
            text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)),
            headers: new Headers(answer.headers || {}),
        };
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function payloadText(stamp) {
    const records = {};
    for (let index = 0; index < 300; index += 1) records[`s_${index}`] = { note: 'x'.repeat(2000), index };
    return `{"formatVersion":1,"exportedAt":"${stamp}","syncScope":"everything","stores":{"settings":${JSON.stringify(records)}}}`;
}

const manifestFor = (text, extra = {}) => ({
    toolashaSync: 1,
    scope: 'everything',
    exportedAt: '2026-12-02T10:00:00.000Z',
    syncSeq: 1,
    server: 'live',
    bytes: text.length,
    hash: contentHash(text),
    ...extra,
});

// Large payloads: under a second alone, has passed the 5 s default on a loaded machine
const SLOW_CASE = { timeout: 30_000 };

describe('a split write that replaced a push this device cannot read', () => {
    test('repairs the parts that push deleted, and the restore then puts that push back', async () => {
        // The gist this device last saw: its own split write
        const base = payloadText('base');
        await writeSyncGist('tok', GIST, manifestFor(base), createSplitSource(base, { passphrase: 'mine' }), 0, null);

        // Another device, with a passphrase this one lacks, pushes chunks between this write's listing and its
        // landing, and so deletes every part this write is about to reuse
        const theirs = payloadText('theirs');
        gist.beforePatch = async () => {
            const sealed = await encryptBytes(await gzipText(theirs), 'theirs');
            const chunks = chunkPayload(sealed.ciphertext);
            const { ciphertext: _ciphertext, ...envelope } = sealed;
            await writeSyncGist(
                'tok',
                GIST,
                manifestFor(theirs, { chunks: chunks.length, compressed: 'gzip', encrypted: { v: 1, ...envelope } }),
                chunks,
                0,
                null
            );
        };
        const mine = payloadText('mine');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const written = await writeSyncGist(
            'tok',
            GIST,
            manifestFor(mine),
            createSplitSource(mine, { passphrase: 'mine' }),
            0,
            null,
            { unattended: true }
        );
        expect(warn.mock.calls.some(([message]) => String(message).includes('went missing'))).toBe(true);
        expect(written.intervening).toHaveLength(1);
        const repairHead = gist.history[0];

        // What `_recoverReplaced` does when the replaced push cannot be read: put it back, held to this write
        const restored = await syncManager._restoreReplaced('tok', GIST, written.intervening.at(-1), [], {
            version: written.version,
        });
        warn.mockRestore();
        expect(restored).toBe(true);
        // The version recovery acted on was the gist's head (the repair, which sits on this write), and still no
        // ETag a later write could revalidate against
        expect(written.version).toBe(repairHead);
        expect(written.etag).toBeNull();
        const head = JSON.parse(gist.files.get(MANIFEST_FILE).content);
        expect(head.exportedAt).toBe('2026-12-02T10:00:00.000Z');
        expect(head.chunks).toBeGreaterThanOrEqual(1);
        expect(head.encrypted).toMatchObject({ v: 1 });
        expect([...gist.files.keys()].some(isPartFileName)).toBe(false);
        // The other device's push reads back as it wrote it
        const read = await readSyncGist('tok', GIST);
        expect(read.manifest.hash).toBe(contentHash(theirs));
    });
});

describe('a failed repair after a write that replaced a push', () => {
    test('the push still folds back or restores the push it replaced', async () => {
        const { serverKind } = await import('./sync-server.js');
        const base = payloadText('base');
        const baseManifest = manifestFor(base, { server: serverKind() });
        await writeSyncGist('tok', GIST, baseManifest, createSplitSource(base, { passphrase: 'mine' }), 0, null);

        // This device: split layout, sealed, last synced at the base write
        device.settings = {
            sync_enabled: true,
            sync_token: 'tok',
            sync_passphrase: 'mine',
            sync_splitGist: true,
            sync_scope: 'everything',
        };
        device.records.set('toolasha_sync_gistId', GIST);
        device.records.set('toolasha_sync_lastSyncedAt', baseManifest.exportedAt);
        device.records.set('toolasha_sync_lastSyncedSeq', 1);
        device.localText = payloadText('mine');

        // Another device, with a passphrase this one lacks, pushes chunks between this write's listing and its
        // landing (deleting every part it reuses); then this write's repair never lands
        const theirs = payloadText('theirs');
        gist.beforePatch = async () => {
            const sealed = await encryptBytes(await gzipText(theirs), 'theirs');
            const chunks = chunkPayload(sealed.ciphertext);
            const { ciphertext: _ciphertext, ...envelope } = sealed;
            await writeSyncGist(
                'tok',
                GIST,
                manifestFor(theirs, {
                    server: serverKind(),
                    chunks: chunks.length,
                    compressed: 'gzip',
                    encrypted: { v: 1, ...envelope },
                }),
                chunks,
                0,
                null
            );
        };
        // Patches: the base write (1), theirs inside this one (2), this write (3), its repair (4)
        gist.failPatch = 4;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        let outcome;
        try {
            outcome = await syncManager.push({ silent: true, unattended: true });
        } finally {
            warn.mockRestore();
            error.mockRestore();
        }
        // The write (3), its failed repair (4), and the restore of their push after it
        expect(gist.patches).toBeGreaterThanOrEqual(5);

        // Their push is back at the head, as they wrote it
        const head = JSON.parse(gist.files.get(MANIFEST_FILE).content);
        expect({ hash: head.hash, outcome }).toMatchObject({ hash: contentHash(theirs) });
        expect(head.encrypted).toMatchObject({ v: 1 });
    });
});

/**
 * Three devices: A writes split; D (a stale chunk writer) deletes the parts A reuses while A's write is in flight,
 * so A sends them again in a repair commit; B lists the gist between A's manifest commit and that repair, and
 * writes after it. `afterRepair` runs once the repair has landed, before B's write does; `startB`, given, starts
 * B's push in place of a bare write.
 */
async function repairRace({ afterRepair = null, bChunks = false, startB = null, server = 'live' } = {}) {
    // Patch 1: the base, A's own earlier write
    const base = payloadText('base');
    await writeSyncGist('tok', GIST, manifestFor(base, { server }), createSplitSource(base), 0, null);

    // Patch 2 (inside A's write): D's chunks, which delete every part
    const theirs = payloadText('theirs');
    gist.beforePatch = async () => {
        const chunks = chunkPayload(theirs);
        await writeSyncGist('tok', GIST, manifestFor(theirs, { chunks: chunks.length, server }), chunks, 0, null);
    };
    let bWrite = null;
    gist.onRepair = async () => {
        let arrived;
        let release;
        const reached = new Promise((resolve) => (arrived = resolve));
        gist.holdManifestWrite = { arrived, released: new Promise((resolve) => (release = resolve)) };
        const bText = payloadText('b');
        const bChunkList = chunkPayload(bText);
        bWrite = startB
            ? startB()
            : bChunks
              ? writeSyncGist('tok', GIST, manifestFor(bText, { chunks: bChunkList.length }), bChunkList, 0, null, {
                    unattended: true,
                })
              : writeSyncGist('tok', GIST, manifestFor(bText), createSplitSource(bText), 0, null, { unattended: true });
        await reached;
        gist.afterCommit = async () => {
            if (afterRepair) await afterRepair();
            release();
        };
    };
    // Patch 3: A's manifest commit; patch 4: its repair; then B's write
    const mine = payloadText('mine');
    const aWritten = await writeSyncGist('tok', GIST, manifestFor(mine, { server }), createSplitSource(mine), 0, null, {
        unattended: true,
    });
    const bWritten = await bWrite;
    return { aWritten, bWritten };
}

/**
 * Run the race with console warnings muted.
 * @param {Object} [options] - For {@link repairRace}
 * @returns {Promise<Object>} Both writes' results
 */
async function quietRepairRace(options) {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
        return await repairRace(options);
    } finally {
        warn.mockRestore();
    }
}

describe('a part repair another device finds between its base and its write', () => {
    test('is not a push that write replaced', async () => {
        const { aWritten, bWritten } = await quietRepairRace();
        // v1 base, v2 D, v3 A's manifest, v4 A's repair, v5 B
        expect(gist.history.slice(0, 3)).toEqual(['v0005', 'v0004', 'v0003']);
        expect(bWritten.basedOn).toBe('v0003');
        expect(bWritten.intervening).toEqual([]);
        expect(bWritten.interveningTruncated).toBe(false);
        // A's own write still reports D's push, which it replaced
        expect(aWritten.intervening).toEqual(['v0002']);
        expect(aWritten.version).toBe('v0004');
    });

    test("B's automatic push writes once and records its own commit", async () => {
        const { serverKind } = await import('./sync-server.js');
        // B: split layout, unsealed, last synced at the base write
        device.settings = { sync_enabled: true, sync_token: 'tok', sync_splitGist: true, sync_scope: 'everything' };
        device.records.set('toolasha_sync_gistId', GIST);
        device.records.set('toolasha_sync_lastSyncedAt', '2026-12-02T10:00:00.000Z');
        device.records.set('toolasha_sync_lastSyncedSeq', 1);
        device.localText = payloadText('b');
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        let outcome;
        try {
            await quietRepairRace({
                server: serverKind(),
                startB: async () => {
                    outcome = await syncManager.push({ silent: true, unattended: true });
                    return null;
                },
            });
        } finally {
            error.mockRestore();
        }
        // v1 base, v2 D, v3 A's manifest, v4 A's repair, v5 B's push, and no second write after it
        expect(outcome).toMatchObject({ ok: true });
        expect(gist.history).toEqual(['v0005', 'v0004', 'v0003', 'v0002', 'v0001']);
        expect(device.records.get('toolasha_sync_lastPushedVersion')).toBe('v0005');
        expect(JSON.parse(gist.files.get(MANIFEST_FILE).content).basedOn).toBe('v0003');
    });

    test('is not replaced by a device writing chunks either', async () => {
        const { bWritten } = await quietRepairRace({ bChunks: true });
        expect(gist.history[0]).toBe('v0005');
        expect(bWritten.basedOn).toBe('v0003');
        expect(bWritten.intervening).toEqual([]);
    });

    test('a real push landing after the repair is still reported', async () => {
        const { bWritten } = await quietRepairRace({
            afterRepair: async () => {
                // Patch 5: a third device's own write, between A's repair and B's write
                const other = payloadText('other');
                const chunks = chunkPayload(other);
                await writeSyncGist('tok', GIST, manifestFor(other, { chunks: chunks.length }), chunks, 0, null);
            },
        });
        // v4 A's repair, v5 the other device, v6 B
        expect(gist.history[0]).toBe('v0006');
        expect(bWritten.basedOn).toBe('v0003');
        expect(bWritten.intervening).toEqual(['v0005']);
    });

    test('a repair whose manifest cannot be read is still reported', async () => {
        gist.failRevisions.add('v0004');
        const { bWritten } = await quietRepairRace();
        expect(bWritten.basedOn).toBe('v0003');
        expect(bWritten.intervening).toEqual(['v0004']);
    });
});

/**
 * The race above, then A's next pull. A's bookkeeping is what its push records from its write (the push's
 * `extra`): its last pushed version is the repair, and the commit that carried its manifest is recorded with it.
 * @param {Object} [options] - `foreignBase`: commit a copy of B's write based on that version instead, as a device
 *   that never saw A's push would have written it
 * @returns {Promise<{aWritten: Object}>} A's write
 */
async function raceThenPrepareA({ foreignBase = null } = {}) {
    const { serverKind } = await import('./sync-server.js');
    // B's data differs from A's (a payload's fingerprint leaves its stamp out), so nothing settles as in step
    const bText = payloadText('b').replace('"index":0}', '"index":0,"editedOnB":true}');
    const { aWritten } = await quietRepairRace({
        server: serverKind(),
        startB: () =>
            writeSyncGist(
                'tok',
                GIST,
                manifestFor(bText, { server: serverKind() }),
                createSplitSource(bText),
                0,
                null,
                {
                    unattended: true,
                }
            ),
    });
    if (foreignBase) {
        const manifest = JSON.parse(gist.files.get(MANIFEST_FILE).content);
        await commit({ [MANIFEST_FILE]: { content: JSON.stringify({ ...manifest, basedOn: foreignBase }, null, 2) } });
    }
    const mine = payloadText('mine');
    device.settings = { sync_enabled: true, sync_token: 'tok', sync_splitGist: true, sync_scope: 'everything' };
    device.localText = mine;
    for (const [key, value] of Object.entries({
        toolasha_sync_gistId: GIST,
        toolasha_sync_lastSyncedAt: aWritten.manifest.exportedAt,
        toolasha_sync_lastSyncedSeq: aWritten.syncSeq,
        toolasha_sync_lastHash: contentHash(mine),
        toolasha_sync_lastPushedAt: aWritten.manifest.exportedAt,
        toolasha_sync_lastPushedVersion: aWritten.version ?? null,
        toolasha_sync_lastPushedManifestVersion: aWritten.manifestVersion ?? null,
    })) {
        device.records.set(key, value);
    }
    return { aWritten };
}

/**
 * A's pull, with console noise muted and any dialog it raises recorded (and declined).
 * @param {Object} options - For `syncManager.pull`
 * @returns {Promise<{outcome: Object, asked: Array<string>, replaced: Array<boolean>}>} The pull's outcome, the
 *   dialogs' titles, and what its replaced-push check answered
 */
async function pullAsA(options) {
    const asked = [];
    const ask = vi.spyOn(syncManager, '_ask').mockImplementation(async (_token, question) => {
        asked.push(question?.title);
        return null;
    });
    const check = vi.spyOn(syncManager, '_pushWasReplaced');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        const outcome = await syncManager.pull(options);
        return { outcome, asked, replaced: check.mock.results.map((result) => result.value) };
    } finally {
        check.mockRestore();
        ask.mockRestore();
        warn.mockRestore();
        error.mockRestore();
    }
}

describe("the device whose part repair another device's write was based under", () => {
    test('A records the commit that carried its manifest, proven by reading it back', async () => {
        const { aWritten } = await raceThenPrepareA();
        expect(aWritten.version).toBe('v0004');
        expect(aWritten.manifestVersion).toBe('v0003');
    });

    test("A's silent pull does not read B's write as replacing its push", async () => {
        await raceThenPrepareA();
        const { outcome, replaced } = await pullAsA({ silent: true });
        expect(replaced).toEqual([false]);
        // Past the stand-down into the fast-forward apply (which this harness's storage double cannot finish)
        expect(outcome?.reason).not.toBe('conflict');
        expect(device.records.get('toolasha_sync_unapplied') ?? null).toBeNull();
    });

    test("A's pressed pull raises no conflict dialog", async () => {
        await raceThenPrepareA();
        const { asked, replaced } = await pullAsA({ silent: false });
        expect(replaced).toEqual([false]);
        expect(asked).not.toContain('Sync conflict');
    });

    test('a push based under A’s manifest commit is still a replacement (silent and pressed)', async () => {
        await raceThenPrepareA({ foreignBase: 'v0002' });
        const silent = await pullAsA({ silent: true });
        expect(silent.replaced).toEqual([true]);
        expect(silent.outcome?.reason).toBe('conflict');
        const pressed = await pullAsA({ silent: false });
        expect(pressed.replaced).toEqual([true]);
        expect(pressed.asked).toContain('Sync conflict');
    });

    test('a push record without the manifest commit (an older build) reads as before', async () => {
        await raceThenPrepareA();
        device.records.delete('toolasha_sync_lastPushedManifestVersion');
        const { replaced } = await pullAsA({ silent: true });
        expect(replaced).toEqual([true]);
    });
});

/**
 * The layout a device that never chose one writes, through the real manager, gist client and settings storage.
 * Worst failure: a split write over a chunk gist, which every device on a build older than the split layout
 * stops reading. Mild: a gist kept in chunks longer than it needed to be.
 */
describe('a device that never chose a layout follows the gist', () => {
    const SHARED_STAMPS = 'settings_changedAt_script_settingsMap_shared';

    /** A payload of its own content (a push re-stamps `exportedAt`, so a payload's content hash leaves it out) */
    function textOf(marker) {
        const records = {};
        for (let index = 0; index < 300; index += 1) records[`s_${index}`] = { note: 'x'.repeat(2000), index };
        // A key this sync owns (sync-ownership.js), so a merge of the gist keeps it rather than cleaning it out
        records[`actionSortMode_${marker}`] = { marker };
        return `{"formatVersion":1,"exportedAt":"2026-12-02T10:00:00.000Z","syncScope":"everything","stores":{"settings":${JSON.stringify(records)}}}`;
    }

    /** A gist an older build wrote: sealed chunks, its manifest with no layout of its own */
    async function olderBuildPush(text, extra = {}) {
        const { serverKind } = await import('./sync-server.js');
        const sealed = await encryptBytes(await gzipText(text), 'mine');
        const chunks = chunkPayload(sealed.ciphertext);
        const { ciphertext: _ciphertext, ...envelope } = sealed;
        const manifest = manifestFor(text, {
            server: serverKind(),
            chunks: chunks.length,
            compressed: 'gzip',
            encrypted: { v: 1, ...envelope },
            ...extra,
        });
        await writeSyncGist('tok', GIST, manifest, chunks, 0, null);
        return manifest;
    }

    /** A split write by a device that chose the split layout */
    async function splitPush(text, extra = {}) {
        const { serverKind } = await import('./sync-server.js');
        const manifest = manifestFor(text, { server: serverKind(), ...extra });
        await writeSyncGist('tok', GIST, manifest, createSplitSource(text, { passphrase: 'mine' }), 0, null);
        return manifest;
    }

    /** What the gist's head holds, opened as a pull would */
    async function headPayload() {
        const read = await readSyncGist('tok', GIST);
        const packed = read.manifest.layout === 2 ? read.parts : read.payload;
        return (await syncManager._unpackPayload(read.manifest, packed)).payload;
    }

    /** This device: synced with the gist at `seen`, the split setting at `split` and never touched */
    function joinedAt(seen, split) {
        device.settings = {
            sync_enabled: true,
            sync_token: 'tok',
            sync_passphrase: 'mine',
            sync_splitGist: split,
            sync_scope: 'everything',
        };
        device.records.set('toolasha_sync_gistId', GIST);
        device.records.set('toolasha_sync_lastSyncedAt', seen.exportedAt);
        device.records.set('toolasha_sync_lastSyncedSeq', seen.syncSeq);
        device.localText = textOf('mine');
    }

    const headManifest = () => JSON.parse(gist.files.get(MANIFEST_FILE).content);
    const holdsParts = () => [...gist.files.keys()].some(isPartFileName);

    async function pushQuietly(options = { silent: true, unattended: true }) {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            return await syncManager.push(options);
        } finally {
            warn.mockRestore();
        }
    }

    test('joining a chunk gist with the setting on by default, it keeps writing chunks', async () => {
        joinedAt(await olderBuildPush(textOf('older build')), true);
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        expect(headManifest().layout).toBeUndefined();
        expect(holdsParts()).toBe(false);
        // An older build still reads it
        expect(await headPayload()).toContain('"actionSortMode_mine"');
        // And again on the next push, over the listing this device remembers from its own write
        device.localText = textOf('mine again');
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(await headPayload()).toContain('"actionSortMode_mine again"');
        expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        expect(holdsParts()).toBe(false);
    });

    test('a gist this token may read but not write is not forgotten', async () => {
        const seen = await olderBuildPush(textOf('older build'));
        joinedAt(seen, false);
        device.records.set('toolasha_sync_baseline', { 'settings/x': 'h' });
        gist.readOnly = true;
        const head = gist.history[0];
        expect(await pushQuietly()).toEqual({ ok: false, reason: 'auth' });
        expect(gist.history[0]).toBe(head);
        expect(device.records.get('toolasha_sync_gistId')).toBe(GIST);
        expect(device.records.get('toolasha_sync_lastSyncedAt')).toBe(seen.exportedAt);
        expect(device.records.get('toolasha_sync_baseline')).toEqual({ 'settings/x': 'h' });
    });

    test('a gist that holds nothing of this sync takes the default: split', async () => {
        joinedAt({ exportedAt: '2026-12-01T00:00:00.000Z', syncSeq: 0 }, true);
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(headManifest().layout).toBe(2);
        expect(holdsParts()).toBe(true);
    });

    test('a split gist stays split, even with the setting off and untouched', async () => {
        joinedAt(await splitPush(textOf('split device')), false);
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(headManifest().layout).toBe(2);
        expect(headManifest().chunks).toBe(0);
        // After a page reload (no manifest held in this tab), still split: the base is read, not guessed
        clearRawFileCache();
        device.localText = textOf('after reload');
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(await headPayload()).toContain('"actionSortMode_after reload"');
        expect(headManifest().layout).toBe(2);
    });

    test('a device whose setting was turned off by hand writes chunks, even over a split gist', async () => {
        joinedAt(await splitPush(textOf('split device')), true);
        // The player unticks it: the real save path stamps it as a choice
        const { default: settingsStorage } = await import('../../core/settings-storage.js');
        await settingsStorage.saveSettings(
            { sync_splitGist: { id: 'sync_splitGist', type: 'checkbox', isTrue: false } },
            new Set(['sync_splitGist'])
        );
        device.settings.sync_splitGist = false;
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        expect(holdsParts()).toBe(false);
    });

    test('a chosen layout wins over the gist, on or off', async () => {
        joinedAt(await olderBuildPush(textOf('older build')), true);
        device.records.set(SHARED_STAMPS, { sync_splitGist: { at: 5, seq: null } });
        device.records.set('script_settingsMap_shared', { sync_splitGist: { isTrue: true } });
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(headManifest().layout).toBe(2);

        device.records.set('script_settingsMap_shared', { sync_splitGist: { isTrue: false } });
        device.localText = textOf('mine, off');
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(await headPayload()).toContain('"actionSortMode_mine, off"');
        expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        expect(holdsParts()).toBe(false);
    });

    test('three devices: an older build rewrote a split gist in chunks, and a fresh device keeps it there', async () => {
        // A device that chose split wrote it; an older build (which cannot read it) pushed chunks over it
        await splitPush(textOf('chose split'));
        const older = await olderBuildPush(textOf('older build'), { syncSeq: 2 });
        joinedAt(older, true);
        expect(await pushQuietly()).toMatchObject({ ok: true });
        expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        expect(holdsParts()).toBe(false);
    });

    test('an older build that pushes between the listing and the write: the rewrite puts it back in chunks', async () => {
        joinedAt(await splitPush(textOf('chose split')), false);
        // This device last exchanged the split gist: what it removed and what the older build added are told apart
        const { wholeKeyHashes } = await import('./sync-payload.js');
        device.records.set('toolasha_sync_baseline', wholeKeyHashes(textOf('chose split')));
        // The listing shows split; the older build's chunks land before this write does, and are replaced
        gist.beforePatch = async () => {
            await olderBuildPush(textOf('older build'), { syncSeq: 2, exportedAt: '2026-12-02T11:00:00.000Z' });
        };
        const outcome = await pushQuietly();
        expect(outcome.ok).toBe(true);
        // Its split write (3, followed by the repair of the parts the older build deleted, 4), then the rewrite
        // with the older build's push folded in (5): in chunks, though the gist's head was this device's split write
        expect(gist.patches).toBe(5);
        const splitWrite = JSON.parse(gist.revisions.get(gist.history[2]).get(MANIFEST_FILE).content);
        expect(splitWrite.layout).toBe(2);
        expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        expect(holdsParts()).toBe(false);
        // Both pushes' data in the rewrite: nothing the older build pushed is lost
        const folded = await headPayload();
        expect(folded).toContain('"actionSortMode_mine"');
        expect(folded).toContain('"actionSortMode_older build"');
    });

    /**
     * A chunk gist of a few megabytes: GitHub's answer leaves the manifest out. Worst failure: another device's
     * change overwritten by an automatic push, and then pulled back as lost by that device too. Mild: a merge more.
     */
    describe('a large chunk gist whose answer leaves the manifest out', () => {
        /** A payload with one whole key both devices know, and this device's own beside it when it has one */
        function shared(value, mine = null) {
            const payload = JSON.parse(textOf('common'));
            payload.stores.settings.actionSortMode_shared = { value };
            if (mine) payload.stores.settings.actionSortMode_mine = { value: mine };
            return JSON.stringify(payload);
        }

        /** Both devices in step; the other one then changes the shared key and pushes, and this one changes its own */
        async function otherDevicePushed() {
            const { wholeKeyHashes } = await import('./sync-payload.js');
            const base = shared('before');
            joinedAt(await olderBuildPush(base, { syncSeq: 5 }), false);
            device.records.set('toolasha_sync_lastHash', contentHash(base));
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(base));
            await olderBuildPush(shared('changed there'), {
                syncSeq: 6,
                exportedAt: '2026-12-02T11:00:00.000Z',
            });
            device.localText = shared('before', 'changed here');
        }

        async function standDown() {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            try {
                expect(await syncManager.pull({ silent: true })).toMatchObject({ reason: 'conflict' });
            } finally {
                warn.mockRestore();
            }
            expect(device.records.get('toolasha_sync_gistVersion')).toMatchObject({ current: false });
        }

        test.each([
            ['', 0],
            // Both tries of one download (the page's, then the authenticated one)
            [', its manifest not downloading for a moment', 2],
        ])('a push after a pull that stood down keeps the other device’s change%s', async (_case, failures) => {
            await otherDevicePushed();
            await standDown();
            clearRawFileCache();
            gist.failRawManifest = failures;
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(gist.failRawManifest).toBe(0);
            const { settings } = JSON.parse(await headPayload()).stores;
            expect(settings.actionSortMode_shared).toEqual({ value: 'changed there' });
            expect(settings.actionSortMode_mine).toEqual({ value: 'changed here' });
        });

        test('the merge goes up with a counter above the gist’s', async () => {
            await otherDevicePushed();
            await standDown();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().syncSeq).toBeGreaterThan(6);
        });

        test('a pressed Push writes a counter above a gist this device is far behind', async () => {
            joinedAt(await olderBuildPush(shared('before'), { syncSeq: 5 }), false);
            await olderBuildPush(shared('changed there'), { syncSeq: 9, exportedAt: '2026-12-02T11:00:00.000Z' });
            expect(await pushQuietly({ silent: true })).toMatchObject({ ok: true });
            expect(headManifest().syncSeq).toBeGreaterThan(9);
        });

        test('an unencrypted gist takes an automatic push from a device with no passphrase', async () => {
            const { serverKind } = await import('./sync-server.js');
            const text = shared('before');
            const chunks = chunkPayload(text);
            const manifest = manifestFor(text, { server: serverKind(), chunks: chunks.length, syncSeq: 5 });
            await writeSyncGist('tok', GIST, manifest, chunks, 0, null);
            joinedAt(manifest, false);
            device.settings.sync_passphrase = '';
            device.localText = shared('before', 'changed here');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().encrypted).toBeUndefined();
            expect(await headPayload()).toContain('"actionSortMode_mine"');
        });
    });

    /**
     * A build from before 3.65 pushes its whole stale copy with its own counter plus one, below this device's
     * (#1354). Worst failure: this device's newest edit replaced by that stale copy. Mild: the older build's own
     * change to a key both hold is lost, as it was before.
     */
    describe('a stale copy an older build wrote under a lower counter', () => {
        function shared(value, extra = {}) {
            const payload = JSON.parse(textOf('common'));
            payload.stores.settings.actionSortMode_shared = { value };
            Object.assign(payload.stores.settings, extra);
            return JSON.stringify(payload);
        }

        /** Written straight into the gist, as a build that never reads the gist's counter writes it */
        async function unraisedPush(text, syncSeq) {
            const { serverKind } = await import('./sync-server.js');
            const { ciphertext, ...envelope } = await encryptBytes(await gzipText(text), 'mine');
            const chunks = chunkPayload(ciphertext);
            const manifest = manifestFor(text, {
                server: serverKind(),
                chunks: chunks.length,
                compressed: 'gzip',
                encrypted: { v: 1, ...envelope },
                exportedAt: '2026-12-02T12:00:00.000Z',
                syncSeq,
            });
            await commit({
                [MANIFEST_FILE]: { content: JSON.stringify(manifest) },
                ...Object.fromEntries(
                    chunks.map((chunk, index) => [
                        `toolasha-data-${String(index).padStart(3, '0')}.json`,
                        { content: chunk },
                    ])
                ),
            });
        }

        test.each([
            ['a large chunk gist', false, false],
            ['a small chunk gist', true, false],
            ['a split gist the older build wrote chunks over', true, true],
        ])('%s: the push keeps this device’s edit and the older build’s new key', async (_c, inline, split) => {
            gist.inlineManifest = inline;
            const { wholeKeyHashes } = await import('./sync-payload.js');
            // This device pushed its edit at counter 9
            const exchanged = shared('mine, pushed');
            const seen = split
                ? await splitPush(exchanged, { syncSeq: 9 })
                : await olderBuildPush(exchanged, { syncSeq: 9 });
            joinedAt(seen, split);
            device.records.set('toolasha_sync_lastHash', contentHash(exchanged));
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(exchanged));

            // The older build, last in step before that edit, writes its stale copy and a key of its own
            await unraisedPush(shared('before', { actionSortMode_older: { value: 'added there' } }), 3);
            // This device edits again, and its automatic push meets that write before any pull
            device.localText = shared('mine, newer');
            expect(await pushQuietly()).toMatchObject({ ok: true });

            const { settings } = JSON.parse(await headPayload()).stores;
            expect(settings.actionSortMode_shared).toEqual({ value: 'mine, newer' });
            expect(settings.actionSortMode_older).toEqual({ value: 'added there' });
            expect(headManifest().syncSeq).toBeGreaterThan(9);
        });

        test('one that lands between the listing and the write is folded back without its stale values', async () => {
            gist.inlineManifest = true;
            const { wholeKeyHashes } = await import('./sync-payload.js');
            const exchanged = shared('mine, pushed');
            joinedAt(await olderBuildPush(exchanged, { syncSeq: 9 }), false);
            device.records.set('toolasha_sync_lastHash', contentHash(exchanged));
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(exchanged));
            device.localText = shared('mine, newer');
            // The older build's stale copy lands after this push listed the gist, and the write replaces it
            gist.beforePatch = async () => {
                gist.beforePatch = null;
                await unraisedPush(shared('before', { actionSortMode_older: { value: 'added there' } }), 3);
            };
            expect(await pushQuietly()).toMatchObject({ ok: true });

            const { settings } = JSON.parse(await headPayload()).stores;
            expect(settings.actionSortMode_shared).toEqual({ value: 'mine, newer' });
            expect(settings.actionSortMode_older).toEqual({ value: 'added there' });
        });

        test('one put back whole when its fold fails stays a stale copy to the next merge', async () => {
            gist.inlineManifest = true;
            const { wholeKeyHashes } = await import('./sync-payload.js');
            const exchanged = shared('mine, pushed');
            joinedAt(await olderBuildPush(exchanged, { syncSeq: 9 }), false);
            device.records.set('toolasha_sync_lastHash', contentHash(exchanged));
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(exchanged));
            device.localText = shared('mine, newer');
            gist.beforePatch = async () => {
                gist.beforePatch = null;
                await unraisedPush(shared('before', { actionSortMode_older: { value: 'added there' } }), 3);
            };
            // The fold of the replaced copy breaks: the push puts it back as it was, under a raised counter
            device.failFolds = 1;
            expect(await pushQuietly()).toMatchObject({ ok: false });
            expect(headManifest().basedOn).toBeTruthy();
            expect(headManifest().syncSeq).toBeGreaterThan(9);
            expect(headManifest().unraisedCopy).toBe(true);
            expect(JSON.parse(await headPayload()).stores.settings.actionSortMode_shared).toEqual({ value: 'before' });

            // The next automatic push merges it without taking its stale value
            expect(await pushQuietly()).toMatchObject({ ok: true });
            const { settings } = JSON.parse(await headPayload()).stores;
            expect(settings.actionSortMode_shared).toEqual({ value: 'mine, newer' });
            expect(settings.actionSortMode_older).toEqual({ value: 'added there' });
            expect(headManifest().unraisedCopy).toBeUndefined();
        });
    });

    /**
     * The manifest's record of which builds write the gist. Worst failure: the record lists only new builds
     * while an older one still writes. Mild: the record starts again and its answer waits a window longer.
     */
    describe('the device record in the manifest', () => {
        const stamp = (id, build) => ({ id, build });
        const build = (version) => vi.stubGlobal('GM_info', { script: { version } });

        /** What a build from before 3.97 accepts as a manifest (v3.96.0 gist-client.js:937) */
        const olderBuildReads = (manifest) => !(manifest?.toolashaSync !== 1 || !(Number(manifest?.chunks) >= 1));

        test('three devices, mixed builds: carried by chunk and split writes, dropped by an older build', async () => {
            // Small gist: its listing carries the manifest, so each write sees the record it carries forward
            gist.inlineManifest = true;
            const { serverKind } = await import('./sync-server.js');
            const sealed = async (text) => {
                const packed = await encryptBytes(await gzipText(text), 'mine');
                const { ciphertext, ...envelope } = packed;
                const chunks = chunkPayload(ciphertext);
                return {
                    chunks,
                    manifest: manifestFor(text, {
                        server: serverKind(),
                        chunks: chunks.length,
                        compressed: 'gzip',
                        encrypted: { v: 1, ...envelope },
                    }),
                };
            };

            // Device a (3.98.0) writes chunks into a new gist: the record starts with it, its times unknown (a new
            // gist has no version GitHub timed yet)
            const first = await sealed(textOf('a'));
            await writeSyncGist('tok', GIST, first.manifest, first.chunks, 0, null, { device: stamp('a', '3.98.0') });
            expect(headManifest().devicesSince).toBeNull();
            expect(Object.keys(headManifest().devices)).toEqual(['a']);
            expect(olderBuildReads(headManifest())).toBe(true);

            // Device b (3.99.0) writes split: a is carried, b added, the start kept
            const text = textOf('b');
            await writeSyncGist(
                'tok',
                GIST,
                manifestFor(text, { server: serverKind() }),
                createSplitSource(text, { passphrase: 'mine' }),
                0,
                null,
                { device: stamp('b', '3.99.0') }
            );
            expect(headManifest().layout).toBe(2);
            // The start filled with GitHub's time for a's write, the version b listed
            const since = headManifest().devicesSince;
            expect(since).toBe(gist.times.get(gist.history[1]));
            expect(headManifest().devices).toMatchObject({ a: { build: '3.98.0' }, b: { build: '3.99.0' } });

            // An older build writes its manifest from scratch: no record at all, which reads as unknown
            const older = await sealed(textOf('older'));
            await writeSyncGist('tok', GIST, older.manifest, older.chunks, 0, null);
            expect(headManifest().devices).toBeUndefined();
            expect(headManifest().devicesSince).toBeUndefined();
            const { allDevicesAtLeast } = await import('./sync-devices.js');
            expect(allDevicesAtLeast(headManifest(), '3.97.0', { now: Date.now() + 365 * 86_400_000 })).toBe(false);

            // Device c (3.98.0) writes next: a new record, c alone, starting now; a and b come back as they write
            const third = await sealed(textOf('c'));
            await writeSyncGist('tok', GIST, third.manifest, third.chunks, 0, null, { device: stamp('c', '3.98.0') });
            expect(Object.keys(headManifest().devices)).toEqual(['c']);
            expect(Date.parse(headManifest().devicesSince)).toBeGreaterThanOrEqual(Date.parse(since));
            expect(olderBuildReads(headManifest())).toBe(true);
            // And an older build's reader still reads the stamped chunk gist
            expect((await readSyncGist('tok', GIST)).manifest.devices.c.build).toBe('3.98.0');
        });

        test('a manifest a large chunk gist leaves out of its answer is read by its raw URL and carried', async () => {
            const first = textOf('a');
            const chunks = chunkPayload(first);
            await writeSyncGist('tok', GIST, manifestFor(first, { chunks: chunks.length }), chunks, 0, null, {
                device: stamp('a', '3.98.0'),
            });
            // Another tab (nothing remembered): the listing's answer leaves the manifest out
            clearRawFileCache();
            await writeSyncGist('tok', GIST, manifestFor(first, { chunks: chunks.length }), chunks, 0, null, {
                device: stamp('b', '3.98.0'),
            });
            expect(Object.keys(headManifest().devices).sort()).toEqual(['a', 'b']);
        });

        test('a manifest that cannot be read at all starts a new record rather than one that forgets devices', async () => {
            const first = textOf('a');
            const chunks = chunkPayload(first);
            await writeSyncGist('tok', GIST, manifestFor(first, { chunks: chunks.length }), chunks, 0, null, {
                device: stamp('a', '3.98.0'),
            });
            clearRawFileCache();
            // Its raw download fails
            gist.blobs.delete(gist.files.get(MANIFEST_FILE).sha);
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            await writeSyncGist('tok', GIST, manifestFor(first, { chunks: chunks.length }), chunks, 0, null, {
                device: stamp('b', '3.98.0'),
            });
            warn.mockRestore();
            expect(Object.keys(headManifest().devices)).toEqual(['b']);
        });

        test('through the manager: a lasting device id, and the record kept across a page reload', async () => {
            build('3.98.0');
            joinedAt(await olderBuildPush(textOf('older build')), true);
            expect(await pushQuietly()).toMatchObject({ ok: true });
            const id = device.records.get('toolasha_sync_deviceId');
            expect(id).toMatch(/^[0-9a-f]{32}$/);
            const record = headManifest();
            expect(record.devices).toEqual({ [id]: { build: '3.98.0', seenAt: expect.any(String) } });

            // The next push lists the gist against this device's own write (a head check): the record is carried
            device.localText = textOf('mine between');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().devicesSince).toBe(record.devicesSince);

            // A reload forgets every manifest this tab held: the next push reads the base again and still carries it
            clearRawFileCache();
            device.localText = textOf('mine again');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(await headPayload()).toContain('"actionSortMode_mine again"');
            expect(headManifest().devicesSince).toBe(record.devicesSince);
            expect(device.records.get('toolasha_sync_deviceId')).toBe(id);
        });

        test('an older build that pushes between the listing and the write: the rewrite starts the record again', async () => {
            build('3.98.0');
            gist.inlineManifest = true;
            const { serverKind } = await import('./sync-server.js');
            // A device that chose split, stamped long ago
            const text = textOf('chose split');
            const base = manifestFor(text, { server: serverKind() });
            await writeSyncGist('tok', GIST, base, createSplitSource(text, { passphrase: 'mine' }), 0, null, {
                device: stamp('chooser', '3.99.0'),
            });
            const since = headManifest().devicesSince;
            joinedAt(base, false);
            const { wholeKeyHashes } = await import('./sync-payload.js');
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(text));
            gist.beforePatch = async () => {
                await olderBuildPush(textOf('older build'), { syncSeq: 2, exportedAt: '2026-12-02T11:00:00.000Z' });
            };
            await new Promise((resolve) => setTimeout(resolve, 5));
            expect(await pushQuietly()).toMatchObject({ ok: true });
            // The split write carried the chooser forward; the rewrite after replacing the older build does not:
            // the record it would carry never saw that build
            const splitWrite = JSON.parse(gist.revisions.get(gist.history[2]).get(MANIFEST_FILE).content);
            expect(Object.keys(splitWrite.devices).sort()).toEqual(
                ['chooser', device.records.get('toolasha_sync_deviceId')].sort()
            );
            const head = headManifest();
            expect(Object.keys(head.devices)).toEqual([device.records.get('toolasha_sync_deviceId')]);
            // A new gist's first record has no GitHub time; the split write filled it, and the rewrite starts later
            expect(since).toBeNull();
            expect(head.devicesSince > splitWrite.devicesSince).toBe(true);
        });

        test('a restore puts a revision back with no record', async () => {
            gist.inlineManifest = true;
            const text = textOf('theirs');
            const chunks = chunkPayload(text);
            await writeSyncGist('tok', GIST, manifestFor(text, { chunks: chunks.length }), chunks, 0, null, {
                device: stamp('theirs', '3.98.0'),
            });
            const revision = JSON.parse(gist.files.get(MANIFEST_FILE).content);
            // As `_restoreReplaced` writes it: the revision's manifest, no device named
            await writeSyncGist('tok', GIST, revision, chunks, 0, null, { unattended: true });
            expect(headManifest().devices).toBeUndefined();
        });
    });

    /**
     * #909: a device that never chose a layout switches a chunk gist to split once the manifest's device record
     * shows every writer on a build that reads split, for a whole window. Worst failure: a split write while a
     * device on a build before 3.97.0 still writes the gist (it then cannot read it). Mild: chunks kept longer.
     * Every gist answer here is a large gist's: the manifest truncated and empty, read by its raw URL.
     */
    describe('a chunk gist every writer reads split is switched once', () => {
        const DAY = 86_400_000;
        const build = (version) => vi.stubGlobal('GM_info', { script: { version } });

        afterEach(() => {
            vi.useRealTimers();
            vi.restoreAllMocks();
        });

        /**
         * A sealed chunk push by device `id` on `version`, committed by GitHub `daysAgo` days ago, stamping the
         * manifest's record. `clockDays` sets the device's own clock that many days off (negative: slow)
         */
        async function stampedPush(marker, id, version, daysAgo, { clockDays = 0 } = {}) {
            const { serverKind } = await import('./sync-server.js');
            const text = textOf(marker);
            const sealed = await encryptBytes(await gzipText(text), 'mine');
            const chunks = chunkPayload(sealed.ciphertext);
            const { ciphertext: _ciphertext, ...envelope } = sealed;
            const manifest = manifestFor(text, {
                server: serverKind(),
                chunks: chunks.length,
                compressed: 'gzip',
                encrypted: { v: 1, ...envelope },
            });
            gist.clock = Date.now() - daysAgo * DAY;
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(Date.now() + clockDays * DAY);
            try {
                await writeSyncGist('tok', GIST, manifest, chunks, 0, null, { device: { id, build: version } });
            } finally {
                vi.useRealTimers();
                gist.clock = null;
            }
        }

        /** Two devices on new builds, the record begun 70 days ago by GitHub's clock: settled */
        async function settledGist() {
            await stampedPush('a', 'a', '3.98.0', 70);
            await stampedPush('a later', 'a', '3.98.0', 40);
            await stampedPush('a again', 'a', '3.98.0', 20);
            await stampedPush('b', 'b', '3.99.0', 1);
        }

        /** This device joins the gist as its head stands, its layout setting off and never touched */
        function joinHead(split = false) {
            joinedAt(headManifest(), split);
            build('3.99.0');
        }

        /** The device chose the layout, on this device, as the settings panel stamps it */
        function chose(isTrue) {
            device.records.set(SHARED_STAMPS, { sync_splitGist: { at: 5, seq: null } });
            device.records.set('script_settingsMap_shared', { sync_splitGist: { isTrue } });
            device.settings.sync_splitGist = isTrue;
        }

        test('every writer new for a whole window: the follower writes split, once, and stays split', async () => {
            await settledGist();
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            const head = headManifest();
            expect(head.layout).toBe(2);
            expect(holdsParts()).toBe(true);
            expect([...gist.files.keys()].some((name) => name.startsWith('toolasha-data-'))).toBe(false);
            // The record went on with the switch, this device in it
            expect(Object.keys(head.devices).sort()).toEqual(
                ['a', 'b', device.records.get('toolasha_sync_deviceId')].sort()
            );
            expect(head.devicesBasedOn).toBe(head.basedOn);
            expect(await headPayload()).toContain('"actionSortMode_mine"');

            // The next push finds a split gist and only follows it
            device.localText = textOf('mine again');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
            expect(await headPayload()).toContain('"actionSortMode_mine again"');
        });

        test('a record younger than the window keeps chunks', async () => {
            await stampedPush('a', 'a', '3.98.0', 10);
            await stampedPush('b', 'b', '3.99.0', 1);
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });

        test('a writer whose clock is three months slow cannot age the record', async () => {
            // An older build pushed just now; then two new builds whose clocks run 90 days behind
            await olderBuildPush(textOf('older build'));
            await stampedPush('a', 'a', '3.99.0', 0, { clockDays: -90 });
            await stampedPush('b', 'b', '3.99.0', 0, { clockDays: -90 });
            const since = Date.parse(headManifest().devicesSince);
            expect(Date.now() - since).toBeLessThan(DAY);
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });

        test('a follower whose clock is three months fast cannot judge a young record old', async () => {
            await olderBuildPush(textOf('older build'));
            await stampedPush('a', 'a', '3.99.0', 0);
            await stampedPush('b', 'b', '3.99.0', 0);
            joinHead();
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(Date.now() + 90 * DAY);
            try {
                expect(await pushQuietly()).toMatchObject({ ok: true });
            } finally {
                vi.useRealTimers();
            }
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });

        test('no server time in GitHub’s answers: no switch', async () => {
            await settledGist();
            const since = headManifest().devicesSince;
            // Answers whose history carries no commit time
            gist.times = new Map();
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
            // The record went on with this device's time unknown, not taken from this device's clock
            expect(headManifest().devicesSince).toBe(since);
            expect(headManifest().devices[device.records.get('toolasha_sync_deviceId')].seenAt).toBeNull();
        });

        test('one device on 3.96.x in the record keeps chunks', async () => {
            await settledGist();
            await stampedPush('c', 'c', '3.96.4', 2);
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });

        test('a build that cannot be read keeps chunks', async () => {
            await settledGist();
            await stampedPush('c', 'c', '3.99.0-dev', 2);
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });

        test('an older build that wrote last (no record) keeps chunks', async () => {
            await settledGist();
            await olderBuildPush(textOf('older build'), { syncSeq: 4 });
            expect(headManifest().devices).toBeUndefined();
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });

        test('an older build that put a revision back (the record kept, its basedOn not) keeps chunks', async () => {
            await settledGist();
            const settled = headManifest();
            // As a 3.96 `_restoreReplaced` writes it (v3.96.0 sync-manager.js:1418-1419, gist-client.js:1427-1431):
            // the revision's manifest, record included, under the write's own basedOn (the version it listed) and a
            // raised counter. Committed by hand: this build's own put-back drops the record
            await commit({
                [MANIFEST_FILE]: {
                    content: JSON.stringify({ ...settled, basedOn: gist.history[0], syncSeq: settled.syncSeq + 2 }),
                },
            });
            expect(headManifest().devices).toEqual(settled.devices);
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
            // And the record it carried on is a new one, so the next write is not switched by it either
            expect(Object.keys(headManifest().devices)).toEqual([device.records.get('toolasha_sync_deviceId')]);
        });

        test('a choice of off keeps chunks, whatever the record says', async () => {
            await settledGist();
            joinHead();
            chose(false);
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });

        test('a choice of on writes split, settled record or not (unchanged)', async () => {
            await stampedPush('a', 'a', '3.98.0', 1);
            joinHead(true);
            chose(true);
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
        });

        test('after the switch, a follower whose stored default is off packs split once per push', async () => {
            await settledGist();
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
            const packs = vi.spyOn(syncManager, '_packForWrite');
            for (const marker of ['mine again', 'mine once more']) {
                packs.mockClear();
                device.localText = textOf(marker);
                expect(await pushQuietly()).toMatchObject({ ok: true });
                expect(packs.mock.calls.map(([, split]) => split)).toEqual([true]);
                expect(headManifest().layout).toBe(2);
                expect(await headPayload()).toContain(`"actionSortMode_${marker}"`);
            }
        });

        test('a wrong first guess (an older build rewrote the gist in chunks) costs one repack, no data', async () => {
            await settledGist();
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
            // An older build pushes chunks over the split gist; this device remembers split
            await olderBuildPush(textOf('older build'), { syncSeq: 20, exportedAt: '2026-12-02T12:00:00.000Z' });
            const head = headManifest();
            device.records.set('toolasha_sync_lastSyncedAt', head.exportedAt);
            device.records.set('toolasha_sync_lastSyncedSeq', head.syncSeq);
            const packs = vi.spyOn(syncManager, '_packForWrite');
            device.localText = textOf('mine after');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(packs.mock.calls.map(([, split]) => split)).toEqual([true, false]);
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
            expect(await headPayload()).toContain('"actionSortMode_mine after"');
            // The older build's chunk write ended the record: a new one starts at that write's commit time, so the
            // follower stays in chunks until it has run a whole window again
            const record = headManifest();
            expect(Object.keys(record.devices)).toEqual([device.records.get('toolasha_sync_deviceId')]);
            expect(Date.now() - Date.parse(record.devicesSince)).toBeLessThan(DAY);
            packs.mockClear();
            device.localText = textOf('mine later');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(packs.mock.calls.map(([, split]) => split)).toEqual([false]);
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        });

        test('a split gist with a settled record stays split, packed once with no refused packing', async () => {
            await settledGist();
            joinHead(true);
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
            const packs = vi.spyOn(syncManager, '_packForWrite');
            device.localText = textOf('mine again');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
            expect(packs.mock.calls.map(([, split]) => split)).toEqual([true]);
        });

        test('an older build pushes between the refused packing and the split one: chunks, its data kept', async () => {
            await settledGist();
            joinHead();
            const original = syncManager._packForWrite;
            let raced = false;
            vi.spyOn(syncManager, '_packForWrite').mockImplementation(async function (payload, split) {
                // The first listing showed the settled record; the repack in split is where the older build lands
                if (split && !raced) {
                    raced = true;
                    await olderBuildPush(textOf('older build'), { syncSeq: 9, exportedAt: '2026-12-02T11:00:00.000Z' });
                }
                return original.call(this, payload, split);
            });
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(raced).toBe(true);
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
            expect(await headPayload()).toContain('"actionSortMode_older build"');
        });

        test('an older build pushes between the switching write’s listing and its landing: rewritten in chunks', async () => {
            await settledGist();
            joinHead();
            const { wholeKeyHashes } = await import('./sync-payload.js');
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(textOf('b')));
            // The switching write's listing shows the settled record; the older build's chunks land before it does
            let splitLanding = false;
            const original = syncManager._packForWrite;
            vi.spyOn(syncManager, '_packForWrite').mockImplementation(async function (payload, split) {
                if (split && !splitLanding) {
                    splitLanding = true;
                    gist.beforePatch = async () => {
                        await olderBuildPush(textOf('older build'), {
                            syncSeq: 9,
                            exportedAt: '2026-12-02T11:00:00.000Z',
                        });
                    };
                }
                return original.call(this, payload, split);
            });
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(splitLanding).toBe(true);
            // The split write landed over the older build's push, which it then folded back in chunks
            const switched = [...gist.history]
                .map((version) => gist.revisions.get(version).get(MANIFEST_FILE))
                .filter(Boolean)
                .map((file) => JSON.parse(file.content));
            expect(switched.some((manifest) => manifest.layout === 2)).toBe(true);
            const head = headManifest();
            expect(head.chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
            const folded = await headPayload();
            expect(folded).toContain('"actionSortMode_older build"');
            expect(folded).toContain('"actionSortMode_mine"');
            // The record starts again with this device alone: it never saw the older build's writer
            expect(Object.keys(head.devices)).toEqual([device.records.get('toolasha_sync_deviceId')]);
        });

        test('a split gist raced by a current build writing split: the rewrite stays split, nothing owed (#1289)', async () => {
            await settledGist();
            joinHead();
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
            const { wholeKeyHashes } = await import('./sync-payload.js');
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(textOf('mine')));
            // Another current device's split push lands between this write's listing and its landing
            let raced = false;
            gist.beforePatch = async () => {
                gist.beforePatch = null;
                raced = true;
                const { devices, devicesSince, devicesBasedOn } = headManifest();
                await splitPush(textOf('other device'), {
                    syncSeq: 50,
                    exportedAt: '2026-12-02T11:00:00.000Z',
                    devices,
                    devicesSince,
                    devicesBasedOn,
                });
            };
            device.localText = textOf('mine again');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(raced).toBe(true);
            expect(headManifest().layout).toBe(2);
            expect(await headPayload()).toContain('"actionSortMode_other device"');
            expect(device.records.get('toolasha_sync_chunksOwed') ?? null).toBeNull();
        });

        test('a switching write that stops before its rewrite in chunks: the next push writes chunks (#1289)', async () => {
            await settledGist();
            joinHead();
            const { wholeKeyHashes } = await import('./sync-payload.js');
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(textOf('b')));
            let splitLanding = false;
            const original = syncManager._packForWrite;
            vi.spyOn(syncManager, '_packForWrite').mockImplementation(async function (payload, split) {
                if (split && !splitLanding) {
                    splitLanding = true;
                    gist.beforePatch = async () => {
                        gist.beforePatch = null;
                        await olderBuildPush(textOf('older build'), {
                            syncSeq: 9,
                            exportedAt: '2026-12-02T11:00:00.000Z',
                        });
                    };
                }
                return original.call(this, payload, split);
            });
            // Another tab takes over the moment the split write has landed: the run stops before its rewrite
            const owns = syncManager._stillOwns;
            let stopped = false;
            vi.spyOn(syncManager, '_stillOwns').mockImplementation(function (token) {
                if (!stopped && splitLanding && headManifest().layout === 2) {
                    stopped = true;
                    return false;
                }
                return owns.call(this, token);
            });
            await pushQuietly();
            expect(stopped).toBe(true);
            // Left split over the older build's push, which cannot read it
            expect(headManifest().layout).toBe(2);
            expect(device.records.get('toolasha_sync_chunksOwed')).toEqual({ gistId: GIST });

            // The next automatic push, though the gist is split and every writer it records reads split
            syncManager._stillOwns.mockRestore();
            device.localText = textOf('mine again');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
            expect(device.records.get('toolasha_sync_chunksOwed')).toBeNull();
            // Paid: the push after follows the gist as before
            device.localText = textOf('mine a third time');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
        });

        test('the owed write in chunks is made with nothing local changed since (#1289)', async () => {
            await settledGist();
            joinHead();
            const { wholeKeyHashes, contentHashSliced } = await import('./sync-payload.js');
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(textOf('b')));
            let splitLanding = false;
            const original = syncManager._packForWrite;
            const packs = vi.spyOn(syncManager, '_packForWrite').mockImplementation(async function (payload, split) {
                if (split && !splitLanding) {
                    splitLanding = true;
                    gist.beforePatch = async () => {
                        gist.beforePatch = null;
                        await olderBuildPush(textOf('older build'), {
                            syncSeq: 9,
                            exportedAt: '2026-12-02T11:00:00.000Z',
                        });
                    };
                }
                return original.call(this, payload, split);
            });
            const owns = syncManager._stillOwns;
            let stopped = false;
            vi.spyOn(syncManager, '_stillOwns').mockImplementation(function (token) {
                if (!stopped && splitLanding && headManifest().layout === 2) {
                    stopped = true;
                    return false;
                }
                return owns.call(this, token);
            });
            await pushQuietly();
            expect(stopped).toBe(true);
            expect(headManifest().layout).toBe(2);
            syncManager._stillOwns.mockRestore();
            // The pull that took over landed this device's own split write: it now matches what it last synced
            device.records.set('toolasha_sync_lastHash', await contentHashSliced(device.localText));

            // Nothing local changes, and the next automatic push still writes the chunks it owes
            packs.mockClear();
            const pushed = await pushQuietly();
            expect(pushed).toMatchObject({ ok: true });
            expect(pushed.skipped).toBeFalsy();
            expect(packs.mock.calls.length).toBeGreaterThan(0);
            expect(packs.mock.calls.every(([, split]) => split === false)).toBe(true);
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
            expect(device.records.get('toolasha_sync_chunksOwed')).toBeNull();
            // Paid: with nothing changed, the push after skips again
            expect(await pushQuietly()).toMatchObject({ ok: true, skipped: true, reason: 'unchanged' });
        });

        /** The layout of every manifest the gist's history holds, newest first (1: chunks, 2: split) */
        const layouts = () =>
            [...gist.history]
                .map((version) => gist.revisions.get(version).get(MANIFEST_FILE))
                .filter(Boolean)
                .map((file) => JSON.parse(file.content).layout ?? 1);

        test('an older build pushes while a pressed Push writes: no switch, then or on the next automatic push', async () => {
            await settledGist();
            joinHead();
            const { wholeKeyHashes } = await import('./sync-payload.js');
            device.records.set('toolasha_sync_baseline', wholeKeyHashes(textOf('b')));
            // The older build's chunks land between the pressed write's listing and its landing. A pressed Push
            // never folds back a push it replaced (only an automatic one does), so nothing would undo a switch
            let raced = false;
            gist.beforePatch = async () => {
                raced = true;
                await olderBuildPush(textOf('older build'), { syncSeq: 9, exportedAt: '2026-12-02T11:00:00.000Z' });
            };
            expect(await pushQuietly({ silent: true, unattended: false })).toMatchObject({ ok: true });
            expect(raced).toBe(true);
            expect(await headPayload()).toContain('"actionSortMode_mine"');
            // The older build just wrote: no split manifest may land over it
            expect(layouts()).not.toContain(2);
            // Nor may the pressed write carry the settled record over the push it replaced, for the next
            // automatic push to switch on: that push starts the record again, this device alone
            device.localText = textOf('mine again');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(layouts()).not.toContain(2);
            expect(holdsParts()).toBe(false);
            expect(Object.keys(headManifest().devices)).toEqual([device.records.get('toolasha_sync_deviceId')]);
        });

        test('a pressed Push with no race writes chunks and carries the record; the next automatic push switches', async () => {
            await settledGist();
            joinHead();
            const settledSince = headManifest().devicesSince;
            expect(await pushQuietly({ silent: true, unattended: false })).toMatchObject({ ok: true });
            expect(layouts()[0]).toBe(1);
            expect(headManifest().devicesSince).toBe(settledSince);
            device.localText = textOf('mine again');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(headManifest().layout).toBe(2);
            expect(headManifest().devicesSince).toBe(settledSince);
            expect(await headPayload()).toContain('"actionSortMode_mine again"');
        });

        test('a payload past the split file ceiling stays in the chunks it fits in', SLOW_CASE, async () => {
            await settledGist();
            joinHead();
            // A store per part, more than a gist lists
            const stores = {};
            for (let index = 0; index < 260; index += 1) stores[`store_${index}`] = { [`k${index}`]: index };
            device.localText = JSON.stringify({
                formatVersion: 1,
                exportedAt: '2026-12-02T10:00:00.000Z',
                syncScope: 'everything',
                stores: { settings: { actionSortMode_wide: { marker: 'wide' } }, ...stores },
            });
            const packs = vi.spyOn(syncManager, '_packForWrite');
            const merges = vi.spyOn(syncManager, '_mergeIntoUpload');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            // Chunks first (the setting is off), split for the switch, refused at the ceiling before anything was
            // sent, then chunks (once per packing round: the push merges the gist first, and packs again)
            const sequence = packs.mock.calls.map(([, split]) => split);
            expect(sequence.slice(0, 3)).toEqual([false, true, false]);
            expect(sequence.at(-1)).toBe(false);
            expect(gist.patches).toBe(5);
            expect(merges.mock.calls.length).toBe(1);
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);

            // The next push guesses split (the switch the gist wants) and falls back once: two packings, not three
            packs.mockClear();
            device.localText = device.localText.replace('"marker":"wide"', '"marker":"wider"');
            expect(await pushQuietly()).toMatchObject({ ok: true });
            expect(packs.mock.calls.map(([, split]) => split)).toEqual([true, false]);
            expect(headManifest().chunks).toBeGreaterThanOrEqual(1);
            expect(holdsParts()).toBe(false);
        });
    });
});
