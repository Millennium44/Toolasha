/**
 * Full cleared lists across several devices, through the real pull, push check and upload.
 *
 * Worst failure: a notice nobody cleared vanishing. Mild: a cleared notice coming back. Also unacceptable:
 * devices uploading to each other for good.
 */

import { describe, expect, test, vi } from 'vitest';

// Set while the device syncing runs 3.105.0, whose merge then answers for the notice log
const build = vi.hoisted(() => ({ released: null }));

vi.mock('../../utils/sync-merge-registry.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        mergeForKey: (store, key) => {
            const registration = original.mergeForKey(store, key);
            if (!build.released || !key.startsWith('noticeLog_')) return registration;
            const merge = (local, incoming) => build.released(local, incoming);
            return { ...registration, merge, mergeForPull: merge, foldPull: merge };
        },
    };
});

const { MAX_ENTRIES, noticeLogKey } = await import('./notice-log.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { addsToRemote, exchangeBaseline, mergeForUpload } = await import('../sync/sync-payload.js');

const KEY = noticeLogKey('char-1');
const notice = (at) => ({ at, key: 'buff_ended', subject: '', text: `n${at}` });
const name = (entry) => JSON.stringify([entry.at, entry.key, entry.subject, entry.text]);

/** 3.105.0's mergeNoticeLogs, as released */
function released(local, incoming) {
    const clearedIds = [...new Set([...(local?.clearedIds || []), ...(incoming?.clearedIds || [])])].slice(
        -MAX_ENTRIES
    );
    const cleared = new Set(clearedIds);
    const seen = new Map();
    for (const entry of [...(local?.entries || []), ...(incoming?.entries || [])]) {
        if (!cleared.has(name(entry))) seen.set(name(entry), entry);
    }
    const entries = [...seen.values()].sort((a, b) => a.at - b.at).slice(-MAX_ENTRIES);
    const merged = { entries, seenAt: Math.max(local?.seenAt || 0, incoming?.seenAt || 0) };
    if (clearedIds.length > 0) merged.clearedIds = clearedIds;
    return merged;
}

// 'everything', or the upload leaves stores out and never merges
const text = (log) =>
    JSON.stringify({ formatVersion: 1, syncScope: 'everything', stores: { settings: log ? { [KEY]: log } : {} } });

/** One automatic cycle: a pull when `pulls`, then a push only if this device adds something */
function cycle(device, state, pulls) {
    build.released = device.old ? released : null;
    try {
        if (pulls && state.gist) {
            device.log = mergeForKey('settings', KEY).foldPull(device.log, structuredClone(state.gist));
        }
        const local = text(device.log);
        let pushed = false;
        if (addsToRemote(local, text(state.gist))) {
            const out = mergeForUpload(local, text(state.gist), device.baseline);
            state.gist = JSON.parse(out.text ?? out).stores.settings[KEY];
            pushed = true;
        }
        device.baseline = exchangeBaseline(text(state.gist), local);
        return pushed;
    } finally {
        build.released = null;
    }
}

/** Whether a pull would leave this device's log exactly as it is */
function pullIsNoOp(device, state) {
    build.released = device.old ? released : null;
    try {
        const pulled = mergeForKey('settings', KEY).foldPull(structuredClone(device.log), structuredClone(state.gist));
        return JSON.stringify(pulled) === JSON.stringify(device.log);
    } finally {
        build.released = null;
    }
}

/**
 * Devices with full cleared lists in their own orders, each with its own clock, and notices some have cleared and
 * some nobody has.
 */
function setup(rnd, count, old) {
    const int = (n) => Math.floor(rnd() * n);
    const shuffled = (list) => [...list].sort(() => rnd() - 0.5);
    const pool = Array.from({ length: 260 }, (_, i) => notice(1000 + i));
    const uncleared = new Set();
    const devices = Array.from({ length: count }, (_, d) => {
        const skew = (d - 1) * 3_600_000;
        const gone = shuffled(pool).slice(0, 150 + int(51));
        const goneNames = new Set(gone.map(name));
        const own = Array.from({ length: 1 + int(5) }, (_, i) => notice(10_000_000 + skew + d * 100 + i));
        own.forEach((entry) => uncleared.add(name(entry)));
        // Cleared elsewhere, still shown here
        const stale = shuffled(pool.filter((entry) => !goneNames.has(name(entry)))).slice(0, int(20));
        const log = { entries: [...stale, ...own], seenAt: skew + int(1000), clearedIds: gone.map(name) };
        return { old: d < old, log, baseline: null };
    });
    const everCleared = new Set(devices.flatMap((device) => device.log.clearedIds));
    for (const entry of pool) if (!everCleared.has(name(entry))) uncleared.add(name(entry));
    return { devices, uncleared };
}

function check(seedStart, runs, old, pullChance, deviceCounts = [2, 3, 4]) {
    let seed = seedStart;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const loops = [];
    const lost = [];
    for (let run = 0; run < runs; run++) {
        const { devices, uncleared } = setup(rnd, deviceCounts[run % deviceCounts.length], old);
        const held = devices.map((device) => device.log.entries.map(name).filter((id) => uncleared.has(id)));
        const state = { gist: null };
        let pushes = 0;
        // A round with no upload, after which no pull would change a log, repeats for good: the rounds left only
        // draw their random values, so every run that follows is the same one as before
        let settled = false;
        for (let round = 0; round < 35; round++) {
            pushes = 0;
            for (const device of [...devices].sort(() => rnd() - 0.5)) {
                const pulls = rnd() < pullChance;
                if (!settled) pushes += Number(cycle(device, state, pulls));
            }
            settled ||= pushes === 0 && (pullChance === 0 || devices.every((device) => pullIsNoOp(device, state)));
        }
        if (pushes) loops.push(run);
        devices.forEach((device, d) => {
            const have = new Set(device.log.entries.map(name));
            const gist = new Set(state.gist.entries.map(name));
            if (!held[d].every((id) => have.has(id) && gist.has(id))) lost.push(run);
        });
    }
    return { loops, lost };
}

describe('full cleared lists on several devices', () => {
    test('uploads stop, and no uncleared notice is lost', () => {
        expect(check(11, 45, 0, 0.3)).toEqual({ loops: [], lost: [] });
    }, 30_000);

    // Three or more that never pull can still keep trading names; every device pulls at startup
    test('two devices that only push settle too', () => {
        expect(check(29, 20, 0, 0, [2])).toEqual({ loops: [], lost: [] });
    });

    test('a full list settles with a device still on 3.105.0', () => {
        expect(check(47, 45, 1, 0.3)).toEqual({ loops: [], lost: [] });
    }, 30_000);
});
