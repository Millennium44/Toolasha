/**
 * The automatic push skips building its payload when nothing synced was
 * written since a build last proved this device matched the stored fingerprint
 * — and builds whenever that cannot be proved. See `sync-dirty.js`.
 *
 * Driven through `SyncManager.push`, with storage replaced by a fake whose
 * `onWrite` the test plays: this tab's writes, another tab's committed writes,
 * and the page coming back from the bfcache.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ values: {} }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => settings.values[key] ?? fallback,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'char-A' },
}));

const stored = vi.hoisted(() => ({ map: {}, listeners: new Set(), crossTab: true, queued: [] }));
const calls = vi.hoisted(() => []);
vi.mock('../../core/storage.js', () => {
    const emit = (storeName, keys, origin = 'local') => {
        for (const listener of stored.listeners) listener({ storeName, keys, origin });
    };
    return {
        default: {
            // Lands what `queue()` left waiting, and reports each commit as the real one does
            flushAll: async () => {
                calls.push('flushAll');
                for (const [storeName, keys] of stored.queued.splice(0)) emit(storeName, keys, 'commit');
            },
            get: async (key, _store, fallback = null) => stored.map[key] ?? fallback,
            tryGet: async (key) =>
                stored.map[key] != null ? { found: true, value: stored.map[key] } : { found: false, value: null },
            set: async (key, value, storeName = 'settings') => {
                emit(storeName, [key]);
                stored.map[key] = value;
            },
            // The sync bookkeeping goes down this path, reported as the real one reports it
            putAll: async (storeName, entries) => {
                emit(storeName, Object.keys(entries));
                for (const [key, value] of Object.entries(entries)) stored.map[key] = value;
                return Object.keys(entries).length;
            },
            onWrite: (listener) => {
                stored.listeners.add(listener);
                return () => stored.listeners.delete(listener);
            },
            crossTabWritesVisible: () => stored.crossTab,
        },
    };
});

vi.mock('../../utils/persisted-record.js', () => ({
    flushPersistedRecords: async () => calls.push('flushPersistedRecords'),
}));
vi.mock('../../utils/toast.js', () => ({ showToast: () => null }));
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => null }));
vi.mock('./pull-summary-panel.js', () => ({ openPullSummaryPanel: () => {} }));

const payload = vi.hoisted(() => ({ text: '{"local":1}', buildWait: null, diverge: false }));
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
vi.mock('./sync-payload.js', async (importOriginal) => {
    const mod = {
        // The real filter: which keys can change a payload is what these tests are about
        payloadCarriesKey: (await importOriginal()).payloadCarriesKey,
        buildPayloadJSON: async () => {
            calls.push('buildPayloadJSON');
            if (payload.buildWait) await payload.buildWait();
            return payload.text;
        },
        retryPendingDisplacedDeletes: async () => 0,
        applyPayload: async () => ({ complete: true, failed: [], merged: [], mergeFailed: [], mergeHeld: [] }),
        contentHash: (text) => `h:${String(text).replace(/"exportedAt":"[^"]*",/, '')}`,
        addsToRemote: (local, remote) => local !== remote,
        mergeForUpload: (local, remote) => ({ text: `${remote}+${local}`, remoteAdds: local !== remote }),
        restampRestoredSettings: () => {},
        readGistRecord: async () => ({ state: 'absent' }),
        learnGistExternalKeys: async () => ({ ok: true }),
        RESTORED_BASELINE: '\u0000restoredAt',
        exchangeBaseline: (uploaded, local) => ({ uploaded, local }),
        registeredKeysDiverge: () => payload.diverge,
        assertExternalKeysSaved: async () => {},
        pushTrimsRegisteredKeys: () => false,
        trimmedRegisteredKeys: () => [],
        wholeKeyHashes: (text) => ({ of: text }),
        hashPayload: (text) => `raw:${text}`,
    };
    return withSlicedPayload(mod);
});

const gist = vi.hoisted(() => ({ writes: [] }));
vi.mock('./gist-client.js', () => ({
    clearRawFileCache: () => {},
    GistError: class extends Error {},
    chunkPayload: (text) => [text],
    readSyncGistRevision: async () => {
        throw new Error('no revisions in this fake');
    },
    findSyncGist: async () => null,
    inspectSyncGist: async (_token, id) => ({ id, isSyncGist: true, server: null }),
    readGistHead: async () => null,
    // The last write, read back as a download would (an upload merge's read of the gist)
    readSyncGist: async () => {
        const last = gist.writes.at(-1);
        if (!last) return null;
        return { manifest: last.manifest, payload: last.chunks.join(''), etag: 'e', files: {}, version: null };
    },
    writeSyncGist: async (_token, id, manifest, chunks) => {
        gist.writes.push({ id, manifest, chunks });
        return { id: id ?? 'gist-1', updatedAt: 'now', syncSeq: manifest.syncSeq };
    },
}));

/** A write the fake storage reports to the tracker, as `storage.onWrite` would */
function write(storeName, keys, origin = 'local') {
    for (const listener of stored.listeners) listener({ storeName, keys, origin });
}

/** A debounced write in this tab: reported now, committed by the push's flush */
function queue(storeName, keys) {
    write(storeName, keys, 'local');
    stored.queued.push([storeName, keys]);
}

const builds = () => calls.filter((call) => call === 'buildPayloadJSON').length;
const autoPush = () => syncManager.push({ silent: true, unattended: true });

let syncManager;

beforeEach(async () => {
    // A fresh page each time: the write counter is module state, as on a page load
    vi.resetModules();
    settings.values = { sync_enabled: true, sync_token: 'ghp_secret', sync_scope: 'everything', sync_auto: false };
    stored.map = {};
    stored.listeners.clear();
    stored.crossTab = true;
    stored.queued = [];
    calls.length = 0;
    payload.text = '{"local":1}';
    payload.buildWait = null;
    payload.diverge = false;
    gist.writes = [];
    ({ default: syncManager } = await import('./sync-manager.js'));
    syncManager.busy = false;

    // A pressed Push: creates the gist and stores this payload's fingerprint
    expect((await syncManager.push()).ok).toBe(true);
    calls.length = 0;
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('automatic push with nothing written', () => {
    test('skips building after a push stored the fingerprint of what it built', async () => {
        const result = await autoPush();
        expect(result).toEqual({ ok: true, skipped: true, reason: 'unchanged' });
        expect(builds()).toBe(0);
        expect(gist.writes).toHaveLength(1);
    });

    test('still lands records held in memory before deciding', async () => {
        await autoPush();
        expect(calls).toContain('flushPersistedRecords');
    });

    test('skips building once a build has found the payload unchanged', async () => {
        write('xpHistory', ['char-A_xp']);
        // The value went back to what it was: the build finds the same fingerprint
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(1);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(1);
    });

    test('ignores the sync bookkeeping and stores the sync does not carry', async () => {
        write('settings', ['toolasha_sync_gistVersion', 'toolasha_sync_lastHash']);
        write('openableAnalytics', ['anything']);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(0);
    });
});

describe('writes no payload carries', () => {
    test.each([
        ['the session briefing heartbeat', 'sessionBriefingLastAlive_603281'],
        ['a device-local record', 'toolasha_local_liveGraph_603281'],
        ['a network tally', 'waveGapTally'],
        ["another script's key", 'otherScriptStats'],
        ['the market API cache', 'Toolasha_marketAPI_cache'],
    ])('%s does not make the push build', async (_label, key) => {
        write('settings', [key], 'remote');
        write('settings', [key]);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(0);
    });

    test('a store the backup strips a key from does not count that key', async () => {
        write('labyrinth', ['labyrinthTickCaptureAutosave_603281']);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(0);
    });

    test("the queue monitor's seen stamp does not make the push build, its snapshot does", async () => {
        write('queueSnapshots', ['queueSeen_603281']);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(0);

        write('queueSnapshots', ['queueSnapshot_603281']);
        await autoPush();
        expect(builds()).toBe(1);
    });

    test('a real setting does', async () => {
        write('settings', ['script_settingsMap_603281'], 'remote');
        await autoPush();
        expect(builds()).toBe(1);
    });
});

describe('automatic push after a write', () => {
    test('a write the push flush lands itself does not make the following push build again', async () => {
        queue('xpHistory', ['char-A_xp']);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(1);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(1);
    });

    test('a write still queued after the flush counts against the next push', async () => {
        write('xpHistory', ['char-A_xp']);
        // The flush could not land this one (it failed and was requeued): it commits after the build
        payload.buildWait = async () => write('xpHistory', ['char-A_late'], 'commit');
        expect((await autoPush()).reason).toBe('unchanged');
        payload.buildWait = null;
        payload.text = '{"local":5}';
        await autoPush();
        expect(builds()).toBe(2);
        expect(gist.writes).toHaveLength(2);
    });

    test('a write to a synced store in this tab makes the next push build', async () => {
        write('xpHistory', ['char-A_xp']);
        payload.text = '{"local":2}';
        const result = await autoPush();
        expect(result.ok).toBe(true);
        expect(result.skipped).toBeUndefined();
        expect(builds()).toBe(1);
        expect(gist.writes).toHaveLength(2);
    });

    test('a setting written beside the bookkeeping counts', async () => {
        write('settings', ['toolasha_sync_lastHash', 'script_settingsMap_603281']);
        await autoPush();
        expect(builds()).toBe(1);
    });

    test("another tab's committed write makes the next push build", async () => {
        write('marketListings', ['char-B_listings'], 'remote');
        payload.text = '{"local":3}';
        await autoPush();
        expect(builds()).toBe(1);
        expect(gist.writes).toHaveLength(2);
    });

    test('a bulk write whose keys were not listed counts', async () => {
        write('settings', null, 'remote');
        await autoPush();
        expect(builds()).toBe(1);
    });

    test('a page back from the bfcache builds, having maybe missed other tabs', async () => {
        write(null, null, 'resumed');
        await autoPush();
        expect(builds()).toBe(1);
    });

    test('a write that lands while the payload is being built is not absorbed into it', async () => {
        write('xpHistory', ['char-A_xp']);
        // The build read the stores before this write landed in another tab
        payload.buildWait = async () => write('xpHistory', ['char-B_xp'], 'remote');
        expect((await autoPush()).reason).toBe('unchanged');
        payload.buildWait = null;
        expect(builds()).toBe(1);
        // So the next push must build again rather than trust that fingerprint
        payload.text = '{"local":4}';
        await autoPush();
        expect(builds()).toBe(2);
        expect(gist.writes).toHaveLength(2);
    });
});

describe('when the counter cannot vouch for the database', () => {
    test('a pressed Push always builds', async () => {
        const result = await syncManager.push();
        expect(result.ok).toBe(true);
        expect(builds()).toBe(1);
    });

    test('without cross-tab write announcements every automatic push builds', async () => {
        stored.crossTab = false;
        await autoPush();
        await autoPush();
        expect(builds()).toBe(2);
    });

    test('a stored fingerprint another tab changed sends the push back to building', async () => {
        // Another tab pulled: what is stored is no longer what this tab proved clean
        stored.map.toolasha_sync_lastHash = 'h:something-else';
        const result = await autoPush();
        expect(builds()).toBe(1);
        expect(result.skipped).toBeUndefined();
    });

    test('a changed scope builds', async () => {
        settings.values.sync_scope = 'settings';
        await autoPush();
        expect(builds()).toBe(1);
    });

    test('the clean point expires after an hour', async () => {
        const start = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(start + 59 * 60 * 1000);
        await autoPush();
        expect(builds()).toBe(0);
        Date.now.mockReturnValue(start + 61 * 60 * 1000);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(1);
    });

    test('the first automatic push of a page load builds', async () => {
        vi.resetModules();
        stored.listeners.clear();
        ({ default: syncManager } = await import('./sync-manager.js'));
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(1);
    });
});

describe('the count follows what the scope carries', () => {
    /** Re-prove this page clean for a settings-only payload */
    async function settingsScope() {
        settings.values.sync_scope = 'settings';
        expect((await syncManager.push()).ok).toBe(true);
        calls.length = 0;
    }

    test('a settings-only push ignores writes to stores only a full sync carries', async () => {
        await settingsScope();
        write('characterActivityStatus', ['character_A'], 'remote');
        write('xpHistory', ['char-A_xp']);
        // A bulk write whose keys are not listed, outside the scope, too
        write('marketListings', null, 'remote');
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(0);
    });

    test('a full-sync push counts them', async () => {
        write('characterActivityStatus', ['character_A'], 'remote');
        await autoPush();
        expect(builds()).toBe(1);
    });

    test('a full-sync push does not count the device-only stores and keys', async () => {
        write('actionProgress', ['char-A_progress'], 'remote');
        write('combatStats', ['latestCombatRun_603281']);
        write('combatExport', ['spawnCensus']);
        write('settings', ['panelGeometry', 'modalPositions3', 'bulkSellPanelPosition']);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(0);
    });

    test('the Trials tab folds are this device’s own and never count as a change', async () => {
        write('settings', ['guildTrialSectionFolds']);
        expect((await autoPush()).reason).toBe('unchanged');
        expect(builds()).toBe(0);
    });

    test('a settings-only push still counts a setting', async () => {
        await settingsScope();
        write('settings', ['script_settingsMap_603281'], 'remote');
        await autoPush();
        expect(builds()).toBe(1);
    });

    test.each(['settings', 'everything'])('a write to an unknown store dirties the %s scope', async (scope) => {
        if (scope === 'settings') await settingsScope();
        write(null, null, 'resumed');
        await autoPush();
        expect(builds()).toBe(1);
    });
});

describe('the interval push to a chunk gist with only hot records written (#909)', () => {
    const hourlyPush = () => syncManager.push({ silent: true, unattended: true, hourly: true });
    const MINUTE = 60 * 1000;
    /** Today's UTC date, as the dated recorders name a row */
    const today = () => new Date().toISOString().slice(0, 10);
    /** This device's clock, `minutes` after the last landed push */
    function minutesLater(minutes) {
        const start = Date.parse(stored.map.toolasha_sync_lastPushedAt);
        vi.spyOn(Date, 'now').mockReturnValue(start + minutes * MINUTE);
    }

    test('the push before it settled on chunks', () => {
        expect(stored.map.toolasha_sync_writeLayout).toEqual({ gistId: 'gist-1', split: false });
    });

    test.each([
        ['the XP series', 'xpHistory', 'xpHistory_603281'],
        ['the queue snapshot', 'queueSnapshots', 'queueSnapshot_603281'],
        ['an alchemy session', 'alchemyHistory', 'transmuteSessionsRec_603281_2026-11-30'],
        ["the net-worth series' month", 'networthHistory', `networthSeries_603281_${today().slice(0, 7)}`],
    ])('%s alone waits, without building', async (_label, store, key) => {
        write(store, [key]);
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true, skipped: true, reason: 'hot-only' });
        expect(builds()).toBe(0);
        expect(gist.writes).toHaveLength(1);
    });

    test("the newest day's recorder rows wait, from this tab or another", async () => {
        write('networthHistory', [`combatLootRec_603281_${today()}`, `itemFlowRec_603281_${today()}`]);
        write('networthHistory', [`prodIncomeRec_777_${today().slice(0, 7)}`], 'commit');
        expect((await hourlyPush()).reason).toBe('hot-only');
        expect(builds()).toBe(0);
    });

    test("the running action's loot log hour and the hourly net worth snapshot wait", async () => {
        // A run filed under the hour it started, three hours ago, rewritten every few seconds
        const runHour = new Date(Date.now() - 3 * 60 * MINUTE).toISOString().slice(0, 13);
        write('lootLogHistory', [`lootLogRec_603281_${runHour}`]);
        // The new snapshot, and the one about a day older it deletes
        write('networthHistory', [`networthDetail_603281_${Date.now()}`]);
        write('networthHistory', [`networthDetail_603281_${Date.now() - 25 * 60 * MINUTE}`]);
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true, skipped: true, reason: 'hot-only' });
        expect(builds()).toBe(0);
    });

    /**
     * Active play from the last landed push to the hour: a loot message every five seconds, the XP series every
     * half minute, the queue snapshot every five minutes, the net worth snapshot once, and the interval's tick a
     * few seconds short of every 15 minutes (as a real interval lands against the push's stamp).
     * @param {number} untilMinutes - Where play stops
     * @param {(minute: number) => void} [atMinute] - Called once at the start of each whole minute
     * @returns {Promise<Array<Object>>} What each tick returned
     */
    async function play(untilMinutes, atMinute = () => {}) {
        const start = Date.parse(stored.map.toolasha_sync_lastPushedAt);
        const runHour = new Date(start - 3 * 60 * MINUTE).toISOString().slice(0, 13);
        const outcomes = [];
        const clock = vi.spyOn(Date, 'now');
        for (let second = 5; second <= untilMinutes * 60; second += 5) {
            clock.mockReturnValue(start + second * 1000);
            if (second % 60 === 0) atMinute(second / 60);
            write('lootLogHistory', [`lootLogRec_603281_${runHour}`]);
            if (second % 30 === 0) write('xpHistory', ['xpHistory_603281']);
            if (second % 300 === 0) queue('queueSnapshots', ['queueSnapshot_603281']);
            if (second === 30 * 60) write('networthHistory', [`networthDetail_603281_${start + second * 1000}`]);
            payload.text = `{"local":"t${second}"}`;
            if ((second + 5) % (15 * 60) === 0) outcomes.push(await hourlyPush());
        }
        return outcomes;
    }

    test('active play holds the interval push until the hour since the last push, then sends it all', async () => {
        const outcomes = await play(60);
        // Ticks at 15, 30 and 45 minutes wait without building; the one at the hour sends everything
        expect(outcomes.slice(0, 3)).toEqual(Array(3).fill({ ok: true, skipped: true, reason: 'hot-only' }));
        expect(outcomes[3]).toEqual({ ok: true });
        expect(builds()).toBe(1);
        expect(gist.writes).toHaveLength(2);
        expect(gist.writes[1].manifest.hash).toBe(`h:{"local":"t${60 * 60 - 5}"}`);
    });

    test('a settings change during active play goes up at the next tick', async () => {
        const outcomes = await play(30, (minute) => {
            if (minute === 20) write('settings', ['script_settingsMap_603281']);
        });
        expect(outcomes[0].reason).toBe('hot-only');
        expect(outcomes[1]).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
    });

    test.each([
        ['an old day of a recorder', 'networthHistory', ['combatLootRec_603281_2025-01-04']],
        ['a daily checkpoint beside the XP series', 'xpHistory', ['skillCheckpointRec_603281_2026-12-01']],
        ['a hot record written with a cold one', 'xpHistory', ['xpHistory_603281', 'skillCheckpointRec_603281_x']],
        ['a setting', 'settings', ['script_settingsMap_603281']],
        ['a bulk write that names no keys', 'xpHistory', null],
        // The loot log's settled hours, its cap floor and its deletions are cold
        ['an old hour of the loot log', 'lootLogHistory', ['lootLogRec_603281_2025-01-04T10']],
        ["the loot log's cap floor", 'lootLogHistory', [`lootLogRecFloor_603281_${today()}T10`]],
        ["the loot log's deletions", 'lootLogHistory', ['lootLogRecTomb_603281']],
    ])('%s goes up at once', async (_label, store, keys) => {
        write(store, keys);
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
    });

    test("another tab's cold write goes up at once, after its hot ones waited", async () => {
        write('xpHistory', ['xpHistory_603281'], 'commit');
        expect((await hourlyPush()).reason).toBe('hot-only');
        write('marketListings', ['char-B_listings'], 'remote');
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
    });

    test("the leader's interval is the push that asks to wait", async () => {
        const { AUTO_PUSH_INTERVAL_MS } = await import('./sync-manager.js');
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
        try {
            const push = vi.spyOn(syncManager, 'push').mockResolvedValue({ ok: true });
            vi.spyOn(syncManager, 'pull').mockResolvedValue({ ok: true });
            syncManager._scheduleAuto();
            vi.advanceTimersByTime(AUTO_PUSH_INTERVAL_MS);
            expect(push).toHaveBeenCalledWith({ silent: true, unattended: true, hourly: true });
        } finally {
            syncManager.timers.clearAll?.();
            vi.useRealTimers();
        }
    });

    test('the session handoff push never waits', async () => {
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        // The handoff watcher's call: silent and unattended, not the interval's
        expect(await syncManager.push({ silent: true, unattended: true })).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
    });

    test('a pressed Push never waits', async () => {
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        expect((await syncManager.push()).ok).toBe(true);
        expect(gist.writes).toHaveLength(2);
    });

    test('waits only while the next tick still falls inside the hour since the last push', async () => {
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        minutesLater(44);
        expect((await hourlyPush()).reason).toBe('hot-only');
        // A real tick lands a few seconds short of a whole interval after the push's stamp: still held, so the
        // push goes up at the fourth tick, once an hour
        minutesLater(45 - 5 / 60);
        expect((await hourlyPush()).reason).toBe('hot-only');
        // The tick at 45 minutes is the last one before the hour: it pushes
        minutesLater(45);
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
        // And the hour starts again from that push
        vi.restoreAllMocks();
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":3}';
        expect((await hourlyPush()).reason).toBe('hot-only');
    });

    test('a last-push time in the future, or none, pushes', async () => {
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        minutesLater(-5);
        expect(await hourlyPush()).toEqual({ ok: true });
        vi.restoreAllMocks();
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":3}';
        stored.map.toolasha_sync_lastPushedAt = null;
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(3);
    });

    test('a page closed before the hourly push leaves its writes to the next page, whose first push sends them', async () => {
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        expect((await hourlyPush()).reason).toBe('hot-only');
        // The tab closes: the write is in IndexedDB (the fake keeps `stored`), the page's memory is gone
        vi.resetModules();
        stored.listeners.clear();
        ({ default: syncManager } = await import('./sync-manager.js'));
        syncManager.busy = false;
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
    });

    test('a write in chunks owed to the gist is never held', async () => {
        // A switching run superseded before its chunk rewrite: the owed note landed, the layout record still chunks
        stored.map.toolasha_sync_writeLayout = { gistId: 'gist-1', split: false };
        stored.map.toolasha_sync_chunksOwed = { gistId: 'gist-1' };
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(builds()).toBe(1);
        expect(gist.writes).toHaveLength(2);
    });

    test("character select's activity status, rewritten on every action message, still waits", async () => {
        for (let i = 0; i < 20; i += 1) {
            write('characterActivityStatus', ['character_603281']);
            write('characterActivityStatus', ['accountPreferences']);
            write('xpHistory', ['xpHistory_603281']);
        }
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true, skipped: true, reason: 'hot-only' });
        expect(builds()).toBe(0);
        // Another record in the store (not one the collector writes) still goes up
        write('characterActivityStatus', ['character_603281_extra']);
        expect(await hourlyPush()).toEqual({ ok: true });
    });

    describe('the tab going hidden while a hold is in effect', () => {
        /** A page whose visibility the test sets, with the leader's hidden watch on it */
        function hiddenPage() {
            const page = new EventTarget();
            page.visibilityState = 'visible';
            vi.stubGlobal('document', page);
            settings.values.sync_auto = true;
            hiddenPush = vi.spyOn(syncManager, '_pushHeldOnHidden');
            syncManager.isLeader = true;
            syncManager._watchHidden();
            // Past the 15 minutes the hidden push waits after the last landed one
            minutesLater(16);
            return {
                hide: () => {
                    page.visibilityState = 'hidden';
                    page.dispatchEvent(new Event('visibilitychange'));
                },
            };
        }
        let hiddenPush;
        /** The pushes the events started, run to their end however long that takes (a fixed wait lost to a busy machine) */
        const settle = () => Promise.all(hiddenPush.mock.results.map((result) => result.value));

        afterEach(() => {
            syncManager.hiddenUnregister?.();
            syncManager.hiddenUnregister = null;
            syncManager.isLeader = false;
            vi.unstubAllGlobals();
        });

        test('sends what the interval held, built and written', async () => {
            const page = hiddenPage();
            write('xpHistory', ['xpHistory_603281']);
            payload.text = '{"local":2}';
            expect((await hourlyPush()).reason).toBe('hot-only');
            // A slow build, as on a busy machine
            payload.buildWait = () => new Promise((resolve) => setTimeout(resolve, 60));
            page.hide();
            await settle();
            expect(builds()).toBe(1);
            expect(gist.writes).toHaveLength(2);
            expect(gist.writes[1].manifest.hash).toBe('h:{"local":2}');
        });

        test('sends nothing while a rate limit stands, and what was held once it lifts', async () => {
            const page = hiddenPage();
            write('xpHistory', ['xpHistory_603281']);
            payload.text = '{"local":2}';
            syncManager._noteRateLimit(new Date(Date.now() + 5 * 60 * 1000));
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(1);
            minutesLater(16 + 6);
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(2);
        });

        test('hidden again five minutes after its push, with fresh hot writes, it waits', async () => {
            const page = hiddenPage();
            write('xpHistory', ['xpHistory_603281']);
            payload.text = '{"local":2}';
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(2);
            // Back, five minutes of play, hidden again: within 15 minutes of that push, so nothing goes up
            minutesLater(5);
            write('xpHistory', ['xpHistory_603281']);
            write('queueSnapshots', ['queueSnapshot_603281']);
            payload.text = '{"local":3}';
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(2);
            expect(builds()).toBe(1);
        });

        test('sends nothing within 15 minutes of the last push', async () => {
            const page = hiddenPage();
            minutesLater(14);
            write('xpHistory', ['xpHistory_603281']);
            payload.text = '{"local":2}';
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(1);
        });

        test('sends hot writes the interval would hold, before any tick held them', async () => {
            const page = hiddenPage();
            write('queueSnapshots', ['queueSnapshot_603281']);
            payload.text = '{"local":2}';
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(2);
        });

        test('pushes nothing when nothing is held', async () => {
            const page = hiddenPage();
            page.hide();
            await settle();
            expect(builds()).toBe(0);
            expect(gist.writes).toHaveLength(1);
        });

        test('pushes nothing from a tab that is not the leader, or once disposed', async () => {
            const page = hiddenPage();
            syncManager.isLeader = false;
            write('xpHistory', ['xpHistory_603281']);
            payload.text = '{"local":2}';
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(1);
            syncManager.isLeader = true;
            syncManager.cleanup();
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(1);
        });

        test('leaves a cold write to the interval, which sends it at once anyway', async () => {
            const page = hiddenPage();
            write('settings', ['script_settingsMap_603281']);
            payload.text = '{"local":2}';
            page.hide();
            await settle();
            expect(gist.writes).toHaveLength(1);
        });
    });

    test('a gist this device last wrote split is never held', async () => {
        stored.map.toolasha_sync_writeLayout = { gistId: 'gist-1', split: true };
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        expect((await hourlyPush()).skipped).toBeUndefined();
    });

    test('a layout record for another gist, or none, pushes', async () => {
        stored.map.toolasha_sync_writeLayout = { gistId: 'gist-old', split: false };
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true });
        delete stored.map.toolasha_sync_writeLayout;
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":3}';
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(3);
    });

    test('a device that chose split by hand pushes at once, to make the switch', async () => {
        vi.spyOn(syncManager, '_writeLayout').mockResolvedValue({ split: true, follows: false });
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        expect((await hourlyPush()).skipped).toBeUndefined();
    });

    test('without cross-tab write announcements nothing is held', async () => {
        stored.crossTab = false;
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
    });

    test('a pull that changed the stored fingerprint sends the push back to building', async () => {
        write('xpHistory', ['xpHistory_603281']);
        stored.map.toolasha_sync_lastHash = 'h:pulled';
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(builds()).toBe(1);
    });

    test('a push that merged the gist into its upload starts the hour too', async () => {
        // A registered history moved since the last exchange: the push merges, re-entering with the merged text
        payload.diverge = true;
        write('settings', ['script_settingsMap_603281']);
        payload.text = '{"local":2}';
        expect(await hourlyPush()).toEqual({ ok: true });
        expect(gist.writes).toHaveLength(2);
        // It went up merged: the gist's text folded with this device's
        expect(gist.writes[1].manifest.hash).toBe('h:{"local":1}+{"local":2}');
        payload.diverge = false;
        write('xpHistory', ['xpHistory_603281']);
        payload.text = '{"local":3}';
        expect((await hourlyPush()).reason).toBe('hot-only');
        expect(gist.writes).toHaveLength(2);
    });
});
