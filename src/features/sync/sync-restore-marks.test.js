import { vi, describe, test, expect, beforeEach } from 'vitest';

/**
 * A history row another device restored from a backup, reaching a device that still holds the deletion the restore
 * overruled. The real `applyPayload` and `mergeForUpload`, the real importer and the real core/storage.js over a small
 * fake IndexedDB, with a real chunked history. The worst outcome is the restored row gone again for good.
 */
const dm = vi.hoisted(() => {
    const handlers = {};
    const o = {
        characterId: 'c1',
        characterData: {},
        listings: [],
        on: (e, h) => {
            (handlers[e] ||= []).push(h);
        },
        off: (e, h) => {
            handlers[e] = (handlers[e] || []).filter((x) => x !== h);
        },
        emit: (e, d) => (handlers[e] || []).map((h) => h(d)),
        getMarketListings: () => o.listings,
        getCurrentCharacterId: () => o.characterId,
        getCurrentCharacterGameMode: () => 'standard',
    };
    return o;
});
vi.mock('../../core/data-manager.js', () => ({ default: dm }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => {}, onSettingsLoaded: () => () => {} },
}));
vi.mock('../market/listing-archive.js', () => ({
    ARCHIVE_PREFIX: 'marketListingArchiveRec',
    default: { read: async () => [] },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'c1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

function fakeDb(names) {
    const data = new Map(names.map((name) => [name, new Map()]));
    const db = {
        objectStoreNames: Object.assign([...names], { contains: (name) => names.includes(name) }),
        version: 99,
        data,
        close() {},
        transaction(wanted, mode = 'readonly') {
            const name = Array.isArray(wanted) ? wanted[0] : wanted;
            const backing = data.get(name);
            const map = mode === 'readwrite' ? new Map(backing) : backing;
            let aborted = false;
            const txn = {
                oncomplete: null,
                onerror: null,
                onabort: null,
                error: null,
                abort() {
                    if (aborted) return;
                    aborted = true;
                    setTimeout(() => txn.onabort?.(), 0);
                },
            };
            let open = 0;
            let scheduled = false;
            const done = () => {
                if (open === 0 && !scheduled) {
                    scheduled = true;
                    setTimeout(() => {
                        if (aborted) return;
                        if (open === 0) {
                            if (mode === 'readwrite') {
                                if (db.abortWrite === name) {
                                    db.abortWrite = null;
                                    txn.abort();
                                    return;
                                }
                                backing.clear();
                                for (const [key, value] of map) backing.set(key, value);
                            }
                            txn.oncomplete?.();
                        } else scheduled = false;
                    }, 0);
                }
            };
            const req = (fn) => {
                const r = { onsuccess: null, onerror: null, result: undefined, error: null };
                open++;
                setTimeout(() => {
                    if (aborted) return;
                    r.result = fn();
                    r.onsuccess?.({ target: r });
                    open--;
                    done();
                }, 0);
                return r;
            };
            txn.objectStore = () => ({
                get: (k) =>
                    req(() => {
                        if (mode === 'readwrite' && db.failRead === k) {
                            db.failRead = null;
                            txn.abort();
                            return undefined;
                        }
                        return map.has(k) ? structuredClone(map.get(k)) : undefined;
                    }),
                put: (v, k) =>
                    req(() => {
                        map.set(k, structuredClone(v));
                        return k;
                    }),
                delete: (k) =>
                    req(() => {
                        map.delete(k);
                    }),
                getAllKeys: () => req(() => [...map.keys()]),
                openCursor: () => {
                    const entries = [...map.entries()];
                    const r = { onsuccess: null, onerror: null };
                    let at = 0;
                    const step = () => {
                        open++;
                        setTimeout(() => {
                            const hit = at < entries.length;
                            const result = hit
                                ? { key: entries[at][0], value: structuredClone(entries[at][1]), continue: step }
                                : null;
                            at += 1;
                            r.onsuccess?.({ target: { result } });
                            open--;
                            done();
                        }, 0);
                    };
                    step();
                    return r;
                },
            });
            return txn;
        },
    };
    return db;
}

const { default: storage } = await import('../../core/storage.js');
const { applyPayload, mergeForUpload } = await import('./sync-payload.js');
const { createChunkedHistory } = await import('../../utils/chunked-history.js');

storage.ready = Promise.resolve(true);
const STORE = 'marketListings';
const PREFIX = 'restoreMarkRec';
const CHUNK = `${PREFIX}_c1_2026-08-01`;
const TOMBS = `${PREFIX}Tomb_c1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const row = (id, hour) => ({ id, startTime: Date.UTC(2026, 7, 1, hour), totalAttempts: 5 });
const rows = [row('a', 0), row('b', 6), row('c', 12)];
const payloadOf = (entries) =>
    JSON.stringify({
        formatVersion: 1,
        exportedAt: '2026-12-12T00:00:00.000Z',
        syncScope: 'everything',
        stores: { [STORE]: entries },
    });
const build = () =>
    createChunkedHistory({
        storeName: STORE,
        prefix: PREFIX,
        legacyKey: (charId) => `restoreMark_${charId}`,
        groupOf: (entry) => new Date(entry.startTime).toISOString().slice(0, 10),
        compare: (one, two) => one.startTime - two.startTime,
        identityOf: (entry) => entry.id,
        revisionOf: (entry) => entry.totalAttempts,
        immediate: true,
        label: 'RestoreMark',
    });
/** The registered store: the sync folds through the first one built */
const device = build();

let db;
let disk;
beforeEach(() => {
    storage.cleanupPendingWrites?.();
    storage.pendingWrites?.clear();
    storage._restorePendingKeys?.clear();
    storage._restorePendingStores?.clear();
    storage._restoreDepth = 0;
    storage._restoreInProgress = false;
    storage._closingForTeardown = false;
    db = fakeDb([STORE, 'settings']);
    storage.db = db;
    storage.available = true;
    disk = db.data.get(STORE);
    device.forget();
});

/** This device deleted `b`; the gist holds another device's restore of it: the row, and a mark over the deletion */
async function deletedHereRestoredThere() {
    await device.load('c1');
    await device.save('c1', rows);
    await device.save('c1', [rows[0], rows[2]]);
    await sleep(100);
    // The fake database does not order overlapping transactions, so the chunk write can land over the deletions
    // key written beside it: put the deletion where the real one leaves it, and read both back as a page load does
    disk.set(TOMBS, structuredClone(device._tombs));
    device.forget();
    await device.load('c1');
    const deletion = disk.get(TOMBS).b;
    expect(deletion).toMatchObject({ fp: expect.any(String) });
    expect(disk.get(CHUNK).map((entry) => entry.id)).toEqual(['a', 'c']);
    const gist = {
        [CHUNK]: rows,
        [TOMBS]: { b: { at: deletion.at + 5000, fp: '', bulk: false, restored: true } },
    };
    return { deletion, gist };
}

describe('a row another device restored, on a device still holding its deletion', () => {
    test('the pull that brings the restore keeps the row, through a reload', async () => {
        const { gist } = await deletedHereRestoredThere();

        const result = await applyPayload(payloadOf(gist));
        await sleep(100);

        expect(result.complete).toBe(true);
        expect(disk.get(CHUNK).map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
        expect(disk.get(TOMBS).b).toMatchObject({ restored: true });
        device.forget();
        expect((await device.load('c1')).map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    });

    test('an upload merged before pulling does not strip the row from the gist', async () => {
        const { deletion, gist } = await deletedHereRestoredThere();
        const local = payloadOf({ [CHUNK]: [rows[0], rows[2]], [TOMBS]: { b: deletion } });

        const merged = JSON.parse(mergeForUpload(local, payloadOf(gist), null).text);

        expect(merged.stores[STORE][CHUNK].map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
        expect(merged.stores[STORE][TOMBS].b).toMatchObject({ restored: true });
    });

    test('a deletion made here after the restore reaches the gist and wins', async () => {
        const { gist } = await deletedHereRestoredThere();
        await applyPayload(payloadOf(gist));
        await sleep(100);
        device.forget();
        expect((await device.load('c1')).map((entry) => entry.id)).toEqual(['a', 'b', 'c']);

        await device.save('c1', [rows[0], rows[2]]);
        await sleep(100);
        expect(device._tombs.b).toMatchObject({ fp: expect.any(String) });
        // From memory, for the fake database's unordered transactions (see above)
        const local = payloadOf({ [CHUNK]: [rows[0], rows[2]], [TOMBS]: structuredClone(device._tombs) });
        const merged = JSON.parse(mergeForUpload(local, payloadOf(gist), null).text);

        expect(merged.stores[STORE][TOMBS].b.restored).toBeUndefined();
        // The gist's other copy of the chunk still lists b; every device's read drops it by the newer deletion
        await applyPayload(payloadOf(merged.stores[STORE]));
        await sleep(100);
        device.forget();
        expect((await device.load('c1')).map((entry) => entry.id)).toEqual(['a', 'c']);
    });
});
