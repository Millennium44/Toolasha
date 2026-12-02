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
const device = vi.hoisted(() => ({ settings: {}, records: new Map(), localText: '' }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => device.settings[key] ?? fallback,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
// This device's payload, as `buildPayloadJSON` would build it; everything else in the payload module is real
vi.mock('./sync-payload.js', async (importOriginal) => ({
    ...(await importOriginal()),
    buildPayloadJSON: async () => device.localText,
}));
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
    gist.revisions.set(version, new Map(next));
}

function gistBody(files, history) {
    const out = {};
    for (const name of [...files.keys()].sort()) {
        const file = files.get(name);
        out[name] = {
            filename: name,
            size: new TextEncoder().encode(file.content).length,
            // A large gist's answer: every file left out, read by its pinned raw URL
            truncated: true,
            content: '',
            raw_url: `${RAW_HOST}/${file.sha}/${name}`,
        };
    }
    return { id: GIST, description: 'Toolasha sync', files: out, history: history.map((version) => ({ version })) };
}

async function route(url, init = {}) {
    const method = init.method || 'GET';
    if (url.startsWith(RAW_HOST)) {
        const text = gist.blobs.get(url.slice(RAW_HOST.length).split('/')[1]);
        return text === undefined ? { status: 404, body: 'Not Found' } : { status: 200, body: text };
    }
    const path = url.replace('https://api.github.com', '');
    if (path.startsWith(`/gists/${GIST}/commits`)) return { status: 200, body: [{ version: gist.history[0] }] };
    const revision = /^\/gists\/g1\/(v\d+)$/.exec(path);
    if (revision) {
        const at = gist.history.indexOf(revision[1]);
        return { status: 200, body: gistBody(gist.revisions.get(revision[1]), gist.history.slice(at)) };
    }
    if (path === `/gists/${GIST}` && method === 'GET') {
        return { status: 200, body: gistBody(gist.files, gist.history), headers: { etag: `W/"${gist.history[0]}"` } };
    }
    if (path === `/gists/${GIST}` && method === 'PATCH') {
        const body = JSON.parse(init.body);
        if (gist.beforePatch) {
            const hook = gist.beforePatch;
            gist.beforePatch = null;
            await hook();
        }
        gist.patches += 1;
        // A write that never lands: the network, a closed tab
        if (gist.failPatch === gist.patches) return { status: 500, body: { message: 'Server Error' } };
        await commit(body.files);
        return { status: 200, body: gistBody(gist.files, gist.history), headers: { etag: `W/"w-${gist.counter}"` } };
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
