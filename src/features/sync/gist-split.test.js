/**
 * The split gist layout end to end: `sync-split.js` packing and `gist-client.js` writing and reading, against
 * a fake GitHub that keeps the gist's state the way the API does (history, blob-pinned raw URLs, file contents
 * left out past a budget in file-name order, a 304 for a matching ETag).
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

import {
    GistError,
    MANIFEST_FILE,
    chunkPayload,
    clearRawFileCache,
    inspectSyncGist,
    rawCacheForTests,
    readSyncGist,
    readSyncGistRevision,
    resetTransportForTests,
    writeSyncGist,
} from './gist-client.js';
import {
    BIG_RECORD_CHARS,
    chooseDivisor,
    createSplitSource,
    createVerbatimSplitSource,
    cutPayload,
    planCut,
    scanPayload,
    unpackSplit,
} from './sync-split.js';
import { MAX_GIST_FILES, PART_PREFIX, isPartFileName, isSplitManifest } from './sync-layout.js';
import { clearSplitKeys } from './sync-crypto.js';
import { contentHash } from './sync-payload.js';

const GIST = 'g1';
const RAW_HOST = 'https://gist.githubusercontent.com/someone/g1/raw';

/** The fake gist: current files, every blob ever written, every revision's files, newest version first */
let gist;
/** Requests the fake answered, newest last */
let requests;

const utf8Length = (text) => new TextEncoder().encode(text).length;

async function blobHash(text) {
    return rawCacheForTests.blobHash(text);
}

/**
 * Commit a change to the fake gist.
 * @param {Record<string, {content: string}|null>} changes - As a PATCH body's files
 */
async function commit(changes) {
    const next = new Map(gist.files);
    for (const [name, change] of Object.entries(changes)) {
        if (change === null) {
            // A test can have a deleted file's blob stop being served, the worst case for a reader mid-download
            const sha = next.get(name)?.sha;
            next.delete(name);
            if (gist.blobsDieWithFiles && sha && ![...next.values()].some((file) => file.sha === sha)) {
                gist.blobs.delete(sha);
            }
        } else {
            const sha = await blobHash(change.content);
            gist.blobs.set(sha, change.content);
            next.set(name, { content: change.content, sha });
        }
    }
    gist.files = next;
    const version = `v${(gist.counter += 1).toString().padStart(4, '0')}`;
    gist.history.unshift(version);
    gist.revisions.set(version, new Map(next));
}

/** GitHub's API lists at most this many of a gist's files */
const API_FILE_LIMIT = 300;

/**
 * A gist response for a file set: at most the first 300 files by name, contents filled in by name order until
 * the budget runs out
 */
function gistBody(files, history) {
    let budget = gist.budget;
    const out = {};
    for (const name of [...files.keys()].sort().slice(0, API_FILE_LIMIT)) {
        const file = files.get(name);
        const size = utf8Length(file.content);
        const inline = size <= budget;
        if (inline) budget -= size;
        out[name] = {
            filename: name,
            size,
            truncated: !inline,
            content: inline ? file.content : '',
            raw_url: `${RAW_HOST}/${file.sha}/${name}`,
        };
    }
    return {
        id: GIST,
        description: 'Toolasha sync',
        updated_at: '2026-12-02T00:00:00Z',
        files: out,
        history: history.map((version) => ({ version })),
    };
}

async function route(url, init = {}) {
    const method = init.method || 'GET';
    requests.push({ method, url, body: init.body, ifNoneMatch: init.headers?.['If-None-Match'] });
    if (url.startsWith(RAW_HOST)) {
        if (gist.beforeRaw) {
            const hook = gist.beforeRaw;
            gist.beforeRaw = null;
            await hook();
        }
        const [, sha] = url.slice(RAW_HOST.length).split('/');
        const text = gist.blobs.get(sha);
        return text === undefined ? { status: 404, body: 'Not Found' } : { status: 200, body: text };
    }
    const path = url.replace('https://api.github.com', '');
    if (path.startsWith(`/gists/${GIST}/commits`)) {
        return { status: 200, body: [{ version: gist.history[0] }] };
    }
    const revision = /^\/gists\/g1\/(v\d+)$/.exec(path);
    if (revision) {
        return {
            status: 200,
            body: gistBody(gist.revisions.get(revision[1]), gist.history.slice(gist.history.indexOf(revision[1]))),
        };
    }
    if (path === `/gists/${GIST}` && method === 'GET') {
        const etag = `W/"${gist.history[0]}"`;
        if (init.headers?.['If-None-Match'] === etag) return { status: 304, body: '', headers: { etag } };
        return { status: 200, body: gistBody(gist.files, gist.history), headers: { etag } };
    }
    if (path === `/gists/${GIST}` && method === 'PATCH') {
        const body = JSON.parse(init.body);
        if (gist.beforePatch) {
            const hook = gist.beforePatch;
            gist.beforePatch = null;
            await hook(body);
        }
        gist.patches += 1;
        // A write that never lands: the network, a closed tab
        if (gist.failPatch === gist.patches) return { status: 500, body: { message: 'Server Error' } };
        await commit(body.files);
        return {
            status: 200,
            body: gistBody(gist.files, gist.history),
            headers: { etag: `W/"write-${gist.history[0]}"` },
        };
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
        // Generous by default; a test that wants GitHub's large-gist shape lowers it
        budget: 10_000_000,
        beforePatch: null,
        beforeRaw: null,
        patches: 0,
        failPatch: 0,
        blobsDieWithFiles: false,
    };
    requests = [];
    resetTransportForTests();
    clearRawFileCache();
    clearSplitKeys();
    vi.stubGlobal('fetch', async (url, init) => {
        const answer = await route(url, init);
        const status = answer.status;
        return {
            status,
            text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)),
            headers: new Headers(answer.headers || {}),
        };
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

/** A payload in the shape `buildPayloadJSON` writes */
function payloadText(stores, exportedAt = '2026-12-02T10:00:00.000Z') {
    const storeText = Object.entries(stores)
        .map(
            ([name, entries]) =>
                `${JSON.stringify(name)}:{${Object.entries(entries)
                    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
                    .join(',')}}`
        )
        .join(',');
    return `{"formatVersion":1,"exportedAt":${JSON.stringify(exportedAt)},"syncScope":"everything","stores":{${storeText}}}`;
}

/** A store of `count` records of about `size` characters each */
function records(prefix, count, size) {
    const out = {};
    for (let index = 0; index < count; index += 1) out[`${prefix}_${index}`] = { note: 'x'.repeat(size), index };
    return out;
}

function baseManifest(text, extra = {}) {
    return {
        toolashaSync: 1,
        scope: 'everything',
        exportedAt: '2026-12-02T10:00:00.000Z',
        syncSeq: 1,
        bytes: text.length,
        // The real fingerprint, as a push writes it, so every read checks the whole payload against it
        hash: contentHash(text),
        ...extra,
    };
}

/**
 * Read the gist back the way sync-manager does: download, open the parts, then check the whole payload
 * against the manifest's length and hash (sync-manager `verifyAgainstManifest`)
 */
async function readBack(passphrase = '') {
    const remote = await readSyncGist('tok', GIST);
    const text = isSplitManifest(remote.manifest)
        ? await unpackSplit(remote.manifest, remote.parts, passphrase)
        : remote.payload;
    if (text.length !== remote.manifest.bytes || contentHash(text) !== remote.manifest.hash) {
        throw new GistError('parse', 'The sync gist does not match its own manifest checksum.');
    }
    return { ...remote, text };
}

/** The files a recorded PATCH sent with content, and the ones it deleted */
function patchFiles(request) {
    const files = JSON.parse(request.body).files;
    return {
        sent: Object.keys(files).filter((name) => files[name] !== null),
        deleted: Object.keys(files).filter((name) => files[name] === null),
    };
}

const patches = () => requests.filter((request) => request.method === 'PATCH');

async function seedGist() {
    // An existing gist with one plain chunk write, so writes are PATCHes against a listing
    const text = payloadText({ settings: { a: 1 } });
    await commit({
        [MANIFEST_FILE]: { content: JSON.stringify(baseManifest(text, { chunks: 1 })) },
        'toolasha-data-000.json': { content: text },
    });
}

// Large payloads: under a second alone, has passed the 5 s default on a loaded machine
const SLOW_CASE = { timeout: 30_000 };

describe('cutting a payload', () => {
    test('the parts are verbatim spans: joined, they are the text, for every shape', async () => {
        const shapes = [
            payloadText({}),
            payloadText({ settings: { a: 1 } }),
            payloadText({ settings: records('s', 300, 3000), networth: records('n', 50, 40_000), tiny: {} }),
            // Keys JSON escapes, a record far over the big-record line, and a store that is not an object
            `{"formatVersion":1,"exportedAt":"x","stores":{"a":{"q\\"uo\\\\te":"v","big":"${'y'.repeat(BIG_RECORD_CHARS + 5)}","z":[1,{"b":2}]},"odd":[1,2]}}`,
            // Not a payload at all
            'not json',
            '{"stores":5}',
        ];
        for (const text of shapes) {
            const scan = await scanPayload(text);
            const { spans } = planCut(text, scan, null);
            expect(spans.map((span) => text.slice(span.start, span.end)).join('')).toBe(text);
            expect(spans[0].start).toBe(0);
            expect(spans.at(-1).end).toBe(text.length);
        }
    });

    test('a changed record changes only its own part; the exportedAt stamp only the header', async () => {
        const stores = { settings: records('s', 400, 2000), history: records('h', 200, 3000) };
        const before = payloadText(stores);
        stores.history.h_57 = { note: 'changed', index: 57 };
        const after = payloadText(stores, '2026-12-02T11:00:00.000Z');
        const cutBefore = planCut(before, await scanPayload(before), null);
        const cutAfter = planCut(after, await scanPayload(after), null);
        const textsBefore = new Set(cutBefore.spans.map((span) => before.slice(span.start, span.end)));
        const changed = cutAfter.spans.filter((span) => !textsBefore.has(after.slice(span.start, span.end)));
        expect(cutAfter.spans.length).toBe(cutBefore.spans.length);
        expect(changed.map((span) => span.store)).toEqual([null, 'history']);
    });

    test('the scan hands the page a task inside one huge record, not only between records', async () => {
        const record = { list: Array.from({ length: 200_000 }, (_, index) => ({ i: index })) };
        const text = payloadText({ history: { only: record } });
        let clock = 0;
        const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1));
        let yields = 0;
        class CountingChannel {
            constructor() {
                const port1 = { onmessage: null, close() {} };
                this.port1 = port1;
                this.port2 = {
                    postMessage() {
                        yields += 1;
                        queueMicrotask(() => port1.onmessage?.());
                    },
                    close() {},
                };
            }
        }
        vi.stubGlobal('MessageChannel', CountingChannel);
        try {
            const scan = await scanPayload(text);
            expect(scan.stores[0].starts).toHaveLength(1);
            expect(yields).toBeGreaterThan(3);
        } finally {
            now.mockRestore();
        }
    });

    test('a record over the big-record line sits in a part of its own', async () => {
        const stores = { xp: { a: 1, big: 'z'.repeat(BIG_RECORD_CHARS + 1), c: 3 } };
        const text = payloadText(stores);
        const { spans } = cutPayload(text, await scanPayload(text), 1_000_000, null);
        const bigSpan = spans.find((span) => text.slice(span.start, span.end).includes('"big"'));
        expect(text.slice(bigSpan.start, bigSpan.end)).toMatch(/^"big":"z+",$/);
    });

    test('a store crossing a divisor boundary keeps its divisor until it is twice past it', () => {
        const target = 256 * 1024;
        // 1000 records of 1 KB: about 256 records a part
        expect(chooseDivisor(1000, 1000 * 1024, target, undefined)).toBe(256);
        // Grown by half: the ideal moves to ~170, under the 256 kept, so the kept one stays
        expect(chooseDivisor(1500, 1500 * 1024 * 1.5, target, 256)).toBe(256);
        // Records four times bigger: the ideal (64) is a factor of four off, so it moves
        expect(chooseDivisor(1000, 1000 * 4096, target, 256)).toBe(64);
        // A store under the target is one part, and stays one until it passes twice the target
        expect(chooseDivisor(100, target / 2, target, undefined)).toBe(0);
        expect(chooseDivisor(100, target * 1.5, target, 0)).toBe(0);
        expect(chooseDivisor(100, target * 2, target, 0)).toBeGreaterThan(0);
        // A store just past the target is cut in two or so (64 of its 100 records a part); shrinking back under
        // the target keeps that cut, and it becomes one part again only well under it
        expect(chooseDivisor(100, target * 1.1, target, undefined)).toBe(64);
        expect(chooseDivisor(100, target * 0.9, target, 64)).toBe(64);
        expect(chooseDivisor(100, target * 0.4, target, 64)).toBe(0);
    });

    test('a store that crosses a boundary still round-trips through a write and a read', async () => {
        await seedGist();
        let stores = { history: records('h', 40, 5000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const first = (await readBack()).manifest;
        expect(first.divisors.history).toBe(0);
        // Grown to many times the target: the store is cut, every part new
        stores = { history: records('h', 600, 5000) };
        text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const read = await readBack();
        expect(read.manifest.divisors.history).toBeGreaterThan(0);
        expect(read.manifest.parts.length).toBeGreaterThan(5);
        expect(read.text).toBe(text);
    });
});

describe('the split layout round trip', () => {
    test.each([
        ['plaintext', ''],
        ['encrypted', 'hunter2'],
    ])(
        '%s: what is written reads back byte for byte, and the manifest keeps the payload hash',
        async (_label, passphrase) => {
            await seedGist();
            const text = payloadText({ settings: records('s', 200, 1500), history: records('h', 30, 20_000) });
            const written = await writeSyncGist(
                'tok',
                GIST,
                baseManifest(text),
                createSplitSource(text, { passphrase }),
                0,
                null
            );
            expect(written.sent.layout).toBe(2);
            const read = await readBack(passphrase);
            expect(read.text).toBe(text);
            expect(read.manifest).toMatchObject({
                toolashaSync: 1,
                chunks: 0,
                layout: 2,
                hash: contentHash(text),
                bytes: text.length,
            });
            expect(Boolean(read.manifest.encrypted)).toBe(Boolean(passphrase));
            // The seed chunk is gone: a split manifest names none
            expect([...gist.files.keys()].some((name) => name.startsWith('toolasha-data-'))).toBe(false);
            // The manifest sorts before every part, so a listing's content budget reaches it first
            const names = [...gist.files.keys()].sort();
            expect(names.indexOf(MANIFEST_FILE)).toBeLessThan(names.findIndex(isPartFileName));
            if (passphrase) {
                // The plaintext is nowhere in the gist
                for (const [, file] of gist.files) expect(file.content.includes('"s_1"')).toBe(false);
            }
        }
    );

    test('another passphrase is refused by the key check before any part is opened', async () => {
        await seedGist();
        const text = payloadText({ settings: records('s', 20, 100) });
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { passphrase: 'right' }), 0, null);
        await expect(readBack('wrong')).rejects.toMatchObject({ kind: 'passphrase' });
        await expect(readBack('')).rejects.toMatchObject({ kind: 'passphrase' });
    });

    test('an unchanged payload sends only its header part; a changed record sends only its part', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000), history: records('h', 300, 2000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { passphrase: 'p' }), 0, null);
        const total = (await readBack('p')).manifest.parts.length;
        expect(total).toBeGreaterThan(3);

        // The next push: only the stamp moved
        text = payloadText(stores, '2026-12-02T10:15:00.000Z');
        const quiet = await writeSyncGist(
            'tok',
            GIST,
            baseManifest(text),
            createSplitSource(text, { passphrase: 'p' }),
            0,
            null
        );
        expect(quiet.sent).toMatchObject({ layout: 2, partsSent: 1, partsTotal: total });
        const quietPatch = patchFiles(patches().at(-1));
        expect(quietPatch.sent.filter(isPartFileName)).toHaveLength(1);
        expect(quietPatch.sent.filter(isPartFileName)[0]).toMatch(new RegExp(`^${PART_PREFIX}head-`));
        expect((await readBack('p')).text).toBe(text);

        // One record changed
        stores.history.h_9 = { note: 'new', index: 9 };
        text = payloadText(stores, '2026-12-02T10:30:00.000Z');
        const one = await writeSyncGist(
            'tok',
            GIST,
            baseManifest(text),
            createSplitSource(text, { passphrase: 'p' }),
            0,
            null
        );
        expect(one.sent.partsSent).toBe(2);
        expect((await readBack('p')).text).toBe(text);
    });

    test('files are deleted one generation late: what the base named stays one more write', async () => {
        await seedGist();
        const stores = { history: records('h', 30, 20_000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const first = (await readBack()).manifest.parts.map((part) => part.f);
        text = payloadText(stores, 't2');
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const second = (await readBack()).manifest.parts.map((part) => part.f);
        // The first write's header is not named by the second but is kept: a writer racing from the first still finds it
        const oldHead = first.find((name) => !second.includes(name));
        expect(gist.files.has(oldHead)).toBe(true);
        text = payloadText(stores, 't3');
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        expect(gist.files.has(oldHead)).toBe(false);
        // Never more than this write's parts plus its base's
        expect(gist.files.size).toBeLessThanOrEqual(1 + second.length + 2);
    });

    test('switching on, off and on again leaves no file a reader could take for current', async () => {
        await seedGist();
        const stores = { settings: records('s', 200, 2000), history: records('h', 20, 30_000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        expect([...gist.files.keys()].filter(isPartFileName).length).toBeGreaterThan(1);

        // Off: the chunk layout, and every part file deleted in the same write
        text = payloadText(stores, 'off');
        const chunks = chunkPayload(text);
        await writeSyncGist('tok', GIST, baseManifest(text, { chunks: chunks.length }), chunks, 0, null);
        expect([...gist.files.keys()].filter(isPartFileName)).toEqual([]);
        expect((await readBack()).text).toBe(text);

        // On again: every part goes up anew, and the chunks are deleted
        text = payloadText(stores, 'on');
        const again = await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        expect(again.sent.partsSent).toBe(again.sent.partsTotal);
        expect([...gist.files.keys()].filter((name) => name.startsWith('toolasha-data-'))).toEqual([]);
        expect((await readBack()).text).toBe(text);
    });

    test('a change of passphrase rewrites every part; turning encryption off asks nothing of a pressed push', async () => {
        await seedGist();
        const stores = { settings: records('s', 200, 2000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { passphrase: 'one' }), 0, null);
        text = payloadText(stores, 't2');
        const other = await writeSyncGist(
            'tok',
            GIST,
            baseManifest(text),
            createSplitSource(text, { passphrase: 'two' }),
            0,
            null
        );
        expect(other.sent.partsSent).toBe(other.sent.partsTotal);
        expect((await readBack('two')).text).toBe(text);
        // In the clear over an encrypted gist: the same confirmation the chunk layout asks
        const confirmPlaintext = vi.fn(async () => false);
        text = payloadText(stores, 't3');
        await expect(
            writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null, { confirmPlaintext })
        ).rejects.toMatchObject({ kind: 'cancelled' });
        expect(confirmPlaintext).toHaveBeenCalledTimes(1);
        // And an automatic one refuses
        await expect(
            writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null, { unattended: true })
        ).rejects.toMatchObject({ kind: 'passphrase' });
    });
});

describe('what GitHub leaves out', () => {
    test('a manifest left out of a large listing is read by its raw URL, and unchanged parts stay put', async () => {
        await seedGist();
        // Nothing inline at all: every file comes back truncated and empty, as on a gist of a few megabytes
        gist.budget = 0;
        const stores = { settings: records('s', 300, 2000), history: records('h', 300, 2000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        text = payloadText(stores, 't2');
        const second = await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        expect(second.sent.partsSent).toBe(1);
        expect((await readBack()).text).toBe(text);
    });

    test('a write whose echo leaves the manifest out still records its own version (based on one)', async () => {
        await seedGist();
        gist.budget = 0;
        const text = payloadText({ settings: records('s', 20, 100) });
        const written = await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        expect(written.versionFromWrite).toBe(true);
        expect(written.version).toBe(gist.history[0]);
    });

    test('a listing proved unchanged by a 304 uses the manifest this tab read for that version', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const read = await readSyncGist('tok', GIST);
        const known = { gistId: GIST, etag: read.etag, files: read.files, version: read.version, encrypted: false };
        text = payloadText(stores, 't2');
        const before = requests.length;
        const written = await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, known);
        expect(written.sent.partsSent).toBe(1);
        // One conditional listing (a 304) and the write: no second full listing
        const after = requests
            .slice(before)
            .map((request) => `${request.method} ${request.url.includes('raw') ? 'raw' : 'api'}`);
        expect(after).toEqual(['GET api', 'PATCH api']);
    });
});

describe('races and damage', () => {
    test('two writes from the same base: the head and the replaced revision both read whole', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000), history: records('h', 300, 2000) };
        const base = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(base), createSplitSource(base), 0, null);

        const storesA = structuredClone(stores);
        storesA.settings.s_3 = { note: 'device A', index: 3 };
        const textA = payloadText(storesA, 'A');
        const storesB = structuredClone(stores);
        storesB.history.h_4 = { note: 'device B', index: 4 };
        const textB = payloadText(storesB, 'B');

        // B has listed the gist; A's write lands before B's
        gist.beforePatch = async () => {
            await writeSyncGist('tok', GIST, baseManifest(textA), createSplitSource(textA), 0, null);
        };
        const writtenB = await writeSyncGist('tok', GIST, baseManifest(textB), createSplitSource(textB), 0, null);
        expect(writtenB.intervening).toHaveLength(1);

        // Every file the head names is there, and it reads as B wrote it
        expect((await readBack()).text).toBe(textB);
        // A's write, replaced, still reads whole from history
        const revisionA = await readSyncGistRevision('tok', GIST, writtenB.intervening[0]);
        expect(await unpackSplit(revisionA.manifest, revisionA.parts, '')).toBe(textA);
    });

    test('a write from an older listing that deleted a part the new manifest reuses is repaired', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000), history: records('h', 300, 2000) };
        const base = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(base), createSplitSource(base), 0, null);

        // While this write is in flight, an older build (the chunk layout) writes and deletes every part
        const text = payloadText(stores, 'later');
        gist.beforePatch = async () => {
            const old = payloadText(stores, 'old build');
            const chunks = chunkPayload(old);
            await writeSyncGist('tok', GIST, baseManifest(old, { chunks: chunks.length }), chunks, 0, null);
        };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const written = await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        expect(warn.mock.calls.some(([message]) => String(message).includes('went missing'))).toBe(true);
        warn.mockRestore();
        expect(written.versionFromWrite).toBe(false);
        // The version is the repair, which sits on this write (what a restore is held to); its answer is not
        // trusted as this device's record: no ETag, so the manager records nothing a later write revalidates
        expect(written.version).toBe(gist.history[0]);
        expect(written.etag).toBeNull();
        // The repair put the parts back: the head reads whole
        expect((await readBack()).text).toBe(text);

        // The setting switched off: the chunk write that follows lists the gist afresh (no conditional listing
        // against the repair's answer), and lands over it
        const known = written.etag ? { gistId: GIST, etag: written.etag, files: written.files } : null;
        const later = payloadText(stores, 'chunks again');
        const chunks = chunkPayload(later);
        const before = requests.length;
        await writeSyncGist('tok', GIST, baseManifest(later, { chunks: chunks.length }), chunks, 0, known);
        const listing = requests.slice(before).find((request) => request.method === 'GET');
        expect(listing.url).toBe(`https://api.github.com/gists/${GIST}`);
        expect(listing.ifNoneMatch).toBeUndefined();
        expect((await readBack()).text).toBe(later);
    });

    test('a repair that never lands leaves a gist every device still reads and writes', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000), history: records('h', 300, 2000) };
        const base = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(base), createSplitSource(base), 0, null);

        // An older build deletes every part while this write is in flight, and the repair write then fails
        const text = payloadText(stores, 'mine');
        gist.beforePatch = async () => {
            const old = payloadText(stores, 'old build');
            const chunks = chunkPayload(old);
            await writeSyncGist('tok', GIST, baseManifest(old, { chunks: chunks.length }), chunks, 0, null);
        };
        // Patches: the base write (1), this write (2, after the old build's 3 inside it), the repair (4)
        gist.failPatch = 4;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        // The write landed, so it reports what it replaced (for the manager's recovery), flagged and untrusted
        const written = await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        expect(written).toMatchObject({ repairFailed: true, versionFromWrite: false, etag: null });
        expect(written.intervening).toHaveLength(1);
        expect(written.version).toBe(gist.history[0]);
        warn.mockRestore();
        const head = JSON.parse(gist.files.get(MANIFEST_FILE).content);
        expect(head.parts.some((part) => !gist.files.has(part.f))).toBe(true);

        // Another device's pull reads it whole: the missing parts come from the revision it was based on
        clearRawFileCache();
        expect((await readBack()).text).toBe(text);
        // And the writer's next push lands, sending the missing parts again
        const next = payloadText(stores, 'mine again');
        await writeSyncGist('tok', GIST, baseManifest(next), createSplitSource(next), 0, null);
        const nextHead = JSON.parse(gist.files.get(MANIFEST_FILE).content);
        expect(nextHead.parts.every((part) => gist.files.has(part.f))).toBe(true);
        expect((await readBack()).text).toBe(next);
    });

    test('a part the manifest names that the gist does not have is a retry, never damage', async () => {
        await seedGist();
        const text = payloadText({ settings: records('s', 300, 2000), history: records('h', 300, 2000) });
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const victim = [...gist.files.keys()].filter(isPartFileName).at(-1);
        await commit({ [victim]: null });
        clearRawFileCache();
        await expect(readSyncGist('tok', GIST)).rejects.toMatchObject({ kind: 'offline' });
    });

    test("a manifest over another write's files is never read as a mixed payload", async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000) };
        const textA = payloadText(stores, 'A');
        await writeSyncGist('tok', GIST, baseManifest(textA), createSplitSource(textA), 0, null);
        const read = await readSyncGist('tok', GIST);
        // Swap two parts' files: each holds a real part, just not the one its name says
        const [first, second] = read.manifest.parts;
        const swapped = read.parts.slice();
        [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
        expect(first.f).not.toBe(second.f);
        await expect(unpackSplit(read.manifest, swapped, '')).rejects.toMatchObject({ kind: 'parse' });
    });

    test('a build from before the split layout stops at the manifest and reads no part', async () => {
        await seedGist();
        const text = payloadText({ settings: records('s', 300, 2000) });
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const manifest = JSON.parse(gist.files.get(MANIFEST_FILE).content);
        // The exact gate 3.96's `parseSyncGist` and `listedManifest` apply before reading anything
        const oldBuildReads = manifest?.toolashaSync === 1 && Number(manifest?.chunks) >= 1;
        expect(oldBuildReads).toBe(false);
        // And no chunk file is left for it to read even if it tried
        expect([...gist.files.keys()].some((name) => name.startsWith('toolasha-data-'))).toBe(false);
    });
});

describe('the restore paths', () => {
    test('a split revision put back verbatim reads as it was, in its own layout', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000) };
        const textA = payloadText(stores, 'A');
        await writeSyncGist('tok', GIST, baseManifest(textA), createSplitSource(textA, { passphrase: 'p' }), 0, null);
        const versionA = gist.history[0];
        const textB = payloadText({ other: { x: 1 } }, 'B');
        const chunks = chunkPayload(textB);
        await writeSyncGist('tok', GIST, baseManifest(textB, { chunks: chunks.length }), chunks, 0, null, {
            confirmPlaintext: async () => true,
        });

        // A device without the passphrase puts A back, never opening it
        const revision = await readSyncGistRevision('tok', GIST, versionA);
        const { basedOn: _basedOn, ...manifest } = revision.manifest;
        await writeSyncGist('tok', GIST, manifest, createVerbatimSplitSource(manifest, revision.parts), 0, null, {
            unattended: false,
            confirmPlaintext: async () => true,
        });
        expect((await readBack('p')).text).toBe(textA);
    });
});

describe('damage a Push must be able to replace', () => {
    test('a split gist whose manifest is broken is rewritten by a split push, every old part deleted', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        const oldParts = [...gist.files.keys()].filter(isPartFileName);
        await commit({ [MANIFEST_FILE]: { content: '{ not json' } });
        // Left out of the answer too, as on a large gist: read by its raw URL, and found broken
        gist.budget = 0;

        text = payloadText(stores, 'fixed');
        const written = await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null, {
            confirmPlaintext: async () => true,
        });
        expect(written.sent.partsSent).toBe(written.sent.partsTotal);
        expect((await readBack()).text).toBe(text);
        const referenced = new Set(JSON.parse(gist.files.get(MANIFEST_FILE).content).parts.map((part) => part.f));
        for (const name of oldParts) expect(gist.files.has(name) && !referenced.has(name)).toBe(false);
    });

    test('a part whose download answers 404 is a retry, and the gist is not taken for gone', async () => {
        await seedGist();
        const text = payloadText({ settings: records('s', 300, 2000) });
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        clearRawFileCache();
        gist.budget = 0;
        // Listed, but its blob is no longer served
        const victim = [...gist.files.keys()].filter(isPartFileName).at(-1);
        gist.blobs.delete(gist.files.get(victim).sha);
        await expect(readSyncGist('tok', GIST)).rejects.toMatchObject({ kind: 'offline' });
    });
});

describe('a file deleted between the listing and its download', () => {
    test('a chunk reader whose chunk is swapped out under it retries; it never takes the gist for gone', async () => {
        await seedGist();
        gist.budget = 0;
        gist.blobsDieWithFiles = true;
        const text = payloadText({ settings: records('s', 300, 2000) });
        // Listed as chunks; a split write lands before the chunk's download and deletes it
        gist.beforeRaw = async () => {
            await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        };
        await expect(readSyncGist('tok', GIST)).rejects.toMatchObject({ kind: 'offline' });
    });

    test('a split reader whose parts are all gone, from the head and its base, retries', async () => {
        await seedGist();
        const stores = { settings: records('s', 300, 2000) };
        const first = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(first), createSplitSource(first), 0, null);
        gist.budget = 0;
        gist.blobsDieWithFiles = true;
        clearRawFileCache();
        // Listed as split; an older build's chunk write lands before the downloads and deletes every part
        gist.beforeRaw = async () => {
            const chunks = chunkPayload(first);
            await writeSyncGist('tok', GIST, baseManifest(first, { chunks: chunks.length }), chunks, 0, null);
        };
        await expect(readSyncGist('tok', GIST)).rejects.toMatchObject({ kind: 'offline' });
    });
});

describe('the review round', () => {
    test('a pressed push too big for the gist is refused before it asks anything', SLOW_CASE, async () => {
        await seedGist();
        const small = payloadText({ settings: { a: 1 } });
        await writeSyncGist('tok', GIST, baseManifest(small), createSplitSource(small, { passphrase: 'p' }), 0, null);
        const big = {};
        for (let index = 0; index < MAX_GIST_FILES + 10; index += 1) big[`r${index}`] = `${index}`.repeat(10);
        // Every record over the big-record line: one part each, more files than the gist may hold
        for (const key of Object.keys(big)) big[key] = key.repeat(BIG_RECORD_CHARS / 2);
        const text = payloadText({ big });
        const confirmPlaintext = vi.fn(async () => true);
        await expect(
            writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null, { confirmPlaintext })
        ).rejects.toMatchObject({ kind: 'too-large' });
        expect(confirmPlaintext).not.toHaveBeenCalled();
    });

    test('a sealed gist names no store, in its file names or its manifest; a plain one does', async () => {
        await seedGist();
        const stores = { networthHistory: records('n', 300, 2000), guildHistory: records('g', 300, 2000) };
        let text = payloadText(stores);
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { passphrase: 'p' }), 0, null);
        const sealedNames = [...gist.files.keys()].join('\n');
        const manifest = gist.files.get(MANIFEST_FILE).content;
        for (const store of ['networthHistory', 'guildHistory', 'networth', 'guild']) {
            expect(sealedNames).not.toContain(store);
            expect(manifest).not.toContain(store);
        }
        // The keyed divisors are read back: the next push cuts the same way and sends only its header
        text = payloadText(stores, 't2');
        const again = await writeSyncGist(
            'tok',
            GIST,
            baseManifest(text),
            createSplitSource(text, { passphrase: 'p' }),
            0,
            null
        );
        expect(again.sent.partsSent).toBe(1);
        expect((await readBack('p')).text).toBe(text);

        text = payloadText(stores, 't3');
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null, {
            confirmPlaintext: async () => true,
        });
        expect([...gist.files.keys()].some((name) => name.includes('networthHistory'))).toBe(true);
    });

    test('the split keys cost one PBKDF2 block: 256 bits, split by HKDF', async () => {
        const deriveBits = vi.spyOn(globalThis.crypto.subtle, 'deriveBits');
        try {
            await seedGist();
            const text = payloadText({ settings: { a: 1 } });
            await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { passphrase: 'q' }), 0, null);
            const pbkdf2 = deriveBits.mock.calls.filter(([params]) => params?.name === 'PBKDF2');
            expect(pbkdf2).toHaveLength(1);
            expect(pbkdf2[0][2]).toBe(256);
        } finally {
            deriveBits.mockRestore();
        }
    });

    test('two generations of a large gist stay under what GitHub lists, and read whole', SLOW_CASE, async () => {
        await seedGist();
        // Over a hundred records each a part of its own, rewritten in full by a change of passphrase
        const big = {};
        for (let index = 0; index < 130; index += 1) big[`r${index}`] = `${index}-`.repeat(BIG_RECORD_CHARS / 3);
        let text = payloadText({ big });
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { passphrase: 'one' }), 0, null);
        expect(gist.files.size).toBeLessThanOrEqual(MAX_GIST_FILES);
        text = payloadText({ big }, 't2');
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { passphrase: 'two' }), 0, null);
        expect(gist.files.size).toBeLessThanOrEqual(MAX_GIST_FILES);
        expect((await readBack('two')).text).toBe(text);
    });
});

describe('a split gist as the setup sees it', () => {
    test('part files are sync files, not other content the push would sit beside', async () => {
        await seedGist();
        const text = payloadText({ settings: records('s', 300, 2000) });
        await writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text), 0, null);
        await commit({ 'notes.md': { content: 'mine' } });
        const inspected = await inspectSyncGist('tok', GIST);
        expect(inspected.isSyncGist).toBe(true);
        expect(inspected.otherFiles).toBe(1);
    });
});

describe('ceilings', () => {
    test('a write never leaves more files than GitHub lists', async () => {
        expect(MAX_GIST_FILES).toBeLessThan(300);
        await seedGist();
        // Hundreds of big records each a part of its own: more than the ceiling allows
        const big = {};
        for (let index = 0; index < MAX_GIST_FILES + 10; index += 1)
            big[`r${index}`] = 'q'.repeat(BIG_RECORD_CHARS + 1);
        const text = payloadText({ big });
        await expect(
            writeSyncGist('tok', GIST, baseManifest(text), createSplitSource(text, { compress: true }), 0, null)
        ).rejects.toBeInstanceOf(GistError);
    });
});
