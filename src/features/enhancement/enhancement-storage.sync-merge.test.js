/**
 * What the sync does with two devices' enhancement sessions, their deletions and the running session, through the
 * merges `enhancement-storage.js` registers and the upload the sync builds with them.
 */
import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import './enhancement-storage.js';
import { addsToRemote, mergeForUpload } from '../sync/sync-payload.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';

const SESSIONS = 'enhancementTracker_sessions_c1';
const GRAVES = 'enhancementTracker_sessionTombstones_c1';
const RUNNING = 'enhancementTracker_currentSession_c1';
const NOW = Date.UTC(2026, 11, 24);
const DAY = 86_400_000;

const session = (id, attempts, at, more = {}) => ({
    id,
    startTime: 1,
    lastUpdateTime: at,
    totalAttempts: attempts,
    state: 'tracking',
    ...more,
});
const dead = (id, at, attempts) => ({ [id]: at, [`through:${attempts}:${id}`]: at });
const device = (sessions, graves = {}, running = null) => ({
    [SESSIONS]: Object.fromEntries(sessions.map((entry) => [entry.id, entry])),
    [GRAVES]: graves,
    [RUNNING]: running,
});
const text = (settings) => JSON.stringify({ formatVersion: 1, stores: { settings } });

/** Both ways the sync folds two devices; they must agree */
async function fold(mine, theirs, { settled = true } = {}) {
    const pulled = {};
    for (const key of [SESSIONS, GRAVES, RUNNING]) {
        const before = JSON.stringify([mine, theirs]);
        pulled[key] = mergeForKey('settings', key).foldPull(mine[key], theirs[key], {
            download: theirs,
            key,
            sides: [mine, theirs],
        });
        expect(JSON.stringify([mine, theirs])).toBe(before);
    }
    const upload = (await mergeForUpload(text(mine), text(theirs))).text;
    expect(JSON.parse(upload).stores.settings).toEqual(JSON.parse(JSON.stringify(pulled)));
    // Nothing left to send, or two devices would push for ever
    expect(addsToRemote(text(mine), upload)).toBe(false);
    if (settled) expect(addsToRemote(text(theirs), upload)).toBe(false);
    return pulled;
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('two devices with enhancement sessions', () => {
    test('each keeps what the other recorded', async () => {
        const out = await fold(device([session('s1', 3, 100)]), device([session('s2', 5, 200)]));
        expect(Object.keys(out[SESSIONS]).sort()).toEqual(['s1', 's2']);
    });

    test('the copy with more attempts wins, a later stamp or not, with what the other alone knows', async () => {
        const ahead = session('s1', 9, 100, { offlineGaps: [{ from: 1, to: 2, attempts: 4 }], gapAttempts: 1 });
        const stale = session('s1', 6, 900, {
            offlineGaps: [
                { from: 1, to: 2, attempts: 3 },
                { from: 5, to: 6, attempts: 7 },
            ],
            gapAttempts: 2,
            state: 'completed',
        });
        for (const [mine, theirs] of [
            [ahead, stale],
            [stale, ahead],
        ]) {
            const { s1 } = (await fold(device([mine]), device([theirs])))[SESSIONS];
            expect(s1).toMatchObject({ totalAttempts: 9, state: 'tracking', gapAttempts: 2 });
            expect(s1.offlineGaps).toEqual([
                { from: 1, to: 2, attempts: 4 },
                { from: 5, to: 6, attempts: 7 },
            ]);
        }
    });

    test('a deleted session leaves the other device, whichever of them syncs', async () => {
        const holder = device([session('s1', 3, 100), session('s2', 1, 100)]);
        const deleter = device([session('s2', 1, 100)], dead('s1', NOW - 5, 3));
        for (const pair of [
            [holder, deleter],
            [deleter, holder],
        ]) {
            const out = await fold(...pair);
            expect(Object.keys(out[SESSIONS])).toEqual(['s2']);
            expect(out[GRAVES]).toEqual(dead('s1', NOW - 5, 3));
        }
    });

    test('attempts made on another device after the deletion bring the session back everywhere', async () => {
        const out = await fold(device([], dead('s1', NOW - 5, 3)), device([session('s1', 4, 100)]));
        expect(Object.keys(out[SESSIONS])).toEqual(['s1']);
        // No plain id: an older build shows it too
        expect(out[GRAVES]).toEqual({ 'through:3:s1': NOW - 5 });
    });

    test('a device still holding the deletion cannot undo a restore', async () => {
        const restored = device([session('s1', 3, 100)], { 'through:3:s1': NOW });
        const stale = device([], dead('s1', NOW - 5, 3));
        for (const pair of [
            [restored, stale],
            [stale, restored],
        ]) {
            const out = await fold(...pair);
            expect(Object.keys(out[SESSIONS])).toEqual(['s1']);
            expect(out[GRAVES]).toEqual({ 'through:3:s1': NOW });
        }
    });

    test('a deletion after the restore stands', async () => {
        const restored = device([session('s1', 3, 100)], { 'through:3:s1': NOW - 9 });
        const out = await fold(restored, device([], dead('s1', NOW - 5, 3)));
        expect(out[SESSIONS]).toEqual({});
        expect(out[GRAVES]).toEqual(dead('s1', NOW - 5, 3));
    });

    test('an expired deletion is dropped, but not while a copy of the session is still about', async () => {
        const old = NOW - 31 * DAY;
        expect((await fold(device([]), device([], dead('s1', old, 3))))[GRAVES]).toEqual({});
        // Once no copy is left the next push drops it, so that one still has something to send
        const mine = device([session('s1', 3, 100)]);
        const out = await fold(mine, device([], dead('s1', old, 3)), { settled: false });
        expect(out[SESSIONS]).toEqual({});
        expect(out[GRAVES]).toEqual(dead('s1', old, 3));
    });

    test('a deletion another tab saves while the pull is writing is not written over', () => {
        const mine = device([session('s1', 3, 100), session('s2', 1, 100)]);
        const theirs = device([session('s1', 3, 100)], { 'through:0:s9': NOW - 7 });
        const context = { download: theirs, key: GRAVES, sides: [mine, theirs] };
        // The write folds the stored map again, with the context the pull read before
        const stored = dead('s2', NOW - 1, 1);
        const { foldPull, merge } = mergeForKey('settings', GRAVES);
        const both = { ...stored, 'through:0:s9': NOW - 7 };
        expect(foldPull(stored, theirs[GRAVES], context)).toEqual(both);
        // ...and turned round, as when only this device moved
        expect(merge(theirs[GRAVES], stored, context)).toEqual(both);
    });

    test('the running session is one that is there and not finished', async () => {
        const [s1, s2] = [session('s1', 3, 100), session('s2', 5, 200)];
        expect((await fold(device([s1], {}, 's1'), device([s2], {}, 's2')))[RUNNING]).toBe('s2');
        expect((await fold(device([s1], {}, 's1'), device([], dead('s1', NOW - 5, 3), null)))[RUNNING]).toBeNull();
        const done = { ...s2, state: 'completed' };
        expect((await fold(device([s1], {}, 's1'), device([done], {}, 's2')))[RUNNING]).toBe('s1');
    });
});
