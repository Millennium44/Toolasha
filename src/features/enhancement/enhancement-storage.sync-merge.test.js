/**
 * What the sync does with two devices' enhancement sessions, their deletions and the running session, through the
 * merges `enhancement-storage.js` registers and the upload the sync builds with them.
 */
import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import './enhancement-storage.js';
import { addsToRemote, mergeForUpload } from '../sync/sync-payload.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import { foldSessions } from './enhancement-session.js';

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

/** What a device holds once sessions of it were merged by hand, as the tracker leaves it: into the last one named */
function mergeByHand(held, ids, at = NOW - 10) {
    const { [SESSIONS]: sessions, [GRAVES]: graves, [RUNNING]: running } = structuredClone(held);
    const into = foldSessions(ids.map((id) => sessions[id]));
    const stamp = (part) => Object.assign(part, { mergedAt: at }).mergedParts?.forEach(stamp);
    into.mergedParts.slice(1 - ids.length).forEach(stamp);
    for (const id of ids.slice(0, -1)) {
        Object.assign(graves, dead(id, at, held[SESSIONS][id].totalAttempts));
        delete sessions[id];
    }
    return { [SESSIONS]: sessions, [GRAVES]: graves, [RUNNING]: running };
}
/** The attempts of every session a device lists */
const totals = (held) =>
    Object.fromEntries(Object.values(held[SESSIONS]).map((entry) => [entry.id, entry.totalAttempts]));
/** A merge made by a build that kept no record of the parts */
const unrecorded = (held) =>
    JSON.parse(JSON.stringify(held, (key, value) => (key === 'mergedParts' ? undefined : value)));

/** Folds the devices through one gist in the order given, twice round, and says what each ends with */
async function rounds(...devices) {
    let gist = null;
    const held = devices.map((entry) => structuredClone(entry));
    for (let turn = 0; turn < 2 * held.length; turn += 1) {
        const at = turn % held.length;
        gist = gist ? await fold(held[at], gist, { settled: false }) : held[at];
        held[at] = structuredClone(gist);
    }
    for (let at = 0; at < held.length; at += 1) held[at] = await fold(held[at], gist);
    for (const other of held) expect(other).toEqual(held[0]);
    return held[0];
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
            expect(out[GRAVES]).toEqual({ 'restored:s1': NOW });
        }
    });

    test('a deletion after the restore stands', async () => {
        const restored = device([session('s1', 3, 100)], { 'through:3:s1': NOW - 9 });
        const out = await fold(restored, device([], dead('s1', NOW - 5, 3)));
        expect(out[SESSIONS]).toEqual({});
        expect(out[GRAVES]).toEqual({ ...dead('s1', NOW - 5, 3), 'restored:s1': NOW - 9 });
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
        const theirs = device([session('s1', 3, 100)], { 'restored:s9': NOW - 7 });
        const context = { download: theirs, key: GRAVES, sides: [mine, theirs] };
        // The write folds the stored map again, with the context the pull read before
        const stored = dead('s2', NOW - 1, 1);
        const { foldPull, merge } = mergeForKey('settings', GRAVES);
        const both = { ...stored, 'restored:s9': NOW - 7 };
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

describe('sessions merged by hand on one device', () => {
    const X = session('X', 20, 50, { state: 'completed', endTime: 50 });
    const Y = session('Y', 100, 100);
    const both = device([X, Y], {}, 'Y');
    const merged = mergeByHand(both, ['X', 'Y']);
    const goneOn = (held, id, attempts, at = 200) => ({
        ...held,
        [SESSIONS]: { ...held[SESSIONS], [id]: { ...held[SESSIONS][id], totalAttempts: attempts, lastUpdateTime: at } },
    });

    test('the merge reaches a device that did nothing since', async () => {
        for (const mine of [merged, unrecorded(merged)]) {
            for (const order of [
                [mine, both],
                [both, mine],
            ]) {
                const out = await rounds(...order);
                expect(totals(out)).toEqual({ Y: 120 });
                expect(out[GRAVES]).toEqual(dead('X', NOW - 10, 20));
            }
        }
    });

    test.each([105, 130])(
        'one that went on with the session to %i keeps its attempts, and the merged one',
        async (n) => {
            for (const mine of [merged, unrecorded(merged)]) {
                for (const order of [
                    [mine, goneOn(both, 'Y', n)],
                    [goneOn(both, 'Y', n), mine],
                ]) {
                    const out = await rounds(...order);
                    expect(totals(out)).toEqual({ X: 20, Y: n });
                    expect(out[GRAVES].X).toBeUndefined();
                }
            }
        }
    );

    test('one that never heard of the merged session gets it from the record the merge kept', async () => {
        const other = goneOn(device([Y], {}, 'Y'), 'Y', 130);
        for (const order of [
            [merged, other],
            [other, merged],
            [both, merged, other],
            [other, both, merged],
        ]) {
            const out = await rounds(...order);
            expect(totals(out)).toEqual({ X: 20, Y: 130 });
            expect(out[SESSIONS].X).toMatchObject(X);
        }
    });

    test('each keeps its own offline gaps when the merge does not hold', async () => {
        const gap = (from) => ({ from, to: from + 5, count: 2 });
        const parts = device([
            { ...X, offlineGaps: [gap(10)] },
            { ...Y, offlineGaps: [gap(60)] },
        ]);
        const mine = mergeByHand(parts, ['X', 'Y']);
        // As a merge that carries every run's gaps leaves it
        mine[SESSIONS].Y.offlineGaps = [gap(60), gap(10)];
        const out = await rounds(mine, goneOn(parts, 'Y', 130));
        expect(out[SESSIONS].X.offlineGaps).toEqual([gap(10)]);
        expect(out[SESSIONS].Y.offlineGaps).toEqual([gap(60)]);
    });

    test('merged on, one into another: whatever is in no kept copy comes back', async () => {
        const Z = session('Z', 5, 150);
        const three = device([X, Y, Z]);
        const chained = mergeByHand(mergeByHand(three, ['X', 'Y']), ['Y', 'Z']);
        expect(totals(chained)).toEqual({ Z: 125 });
        for (const [other, expected] of [
            [three, { Z: 125 }],
            // Y outlived its merge, and Z holds it as it was then: counted twice, never lost
            [goneOn(three, 'Y', 130), { Y: 130, Z: 125 }],
            // Y comes back as it was merged, with X in it
            [goneOn(three, 'Z', 9), { Y: 120, Z: 9 }],
            [goneOn(device([Z]), 'Z', 9), { Y: 120, Z: 9 }],
        ]) {
            for (const order of [
                [chained, other],
                [other, chained],
            ])
                expect(totals(await rounds(...order))).toEqual(expected);
        }
    });

    test('two devices merging different sessions into one lose neither', async () => {
        const W = session('W', 7, 60);
        const three = device([W, X, Y]);
        const one = mergeByHand(three, ['X', 'Y']);
        const two = mergeByHand(three, ['W', 'Y']);
        for (const order of [
            [one, two],
            [two, one],
        ]) {
            const out = await rounds(...order);
            expect(Object.values(totals(out)).reduce((sum, n) => sum + n)).toBe(127);
        }
    });

    test('a merged session deleted later stays deleted when the merge does not hold', async () => {
        const other = device([{ ...Y, totalAttempts: 130 }], dead('X', NOW - 5, 20));
        for (const order of [
            [merged, other],
            [other, merged],
        ])
            expect(totals(await rounds(...order))).toEqual({ Y: 130 });
    });

    test('a session kept says so itself, for the sync that writes it before its deletion mark', () => {
        // The gist has no marks key yet, so the pull writes the sessions and leaves this device's marks as they were
        const theirs = { [SESSIONS]: goneOn(both, 'Y', 130)[SESSIONS] };
        const context = { download: theirs, key: SESSIONS, sides: [merged, theirs] };
        const { foldPull } = mergeForKey('settings', SESSIONS);
        const pulled = { ...merged, [SESSIONS]: foldPull(merged[SESSIONS], theirs[SESSIONS], context) };
        expect(totals(pulled)).toEqual({ X: 20, Y: 130 });
        const again = foldPull(pulled[SESSIONS], theirs[SESSIONS], { ...context, sides: [pulled, theirs] });
        expect(totals({ [SESSIONS]: again })).toEqual({ X: 20, Y: 130 });
    });

    test('deleting the session elsewhere takes only what that device knew was in it', async () => {
        // It listed X as a session of its own, and deleted only Y
        const unaware = device([X], dead('Y', NOW - 5, 100));
        const never = device([], dead('Y', NOW - 5, 100));
        const aware = device([], { ...dead('Y', NOW - 5, 100), ...dead('X', NOW - 7, 20) });
        for (const [other, expected] of [
            [unaware, { X: 20 }],
            [never, { X: 20 }],
            [aware, {}],
        ]) {
            for (const order of [
                [merged, other],
                [other, merged],
            ])
                expect(totals(await rounds(...order))).toEqual(expected);
        }
    });
});

describe('a session deleted on two devices', () => {
    test('stays deleted whichever syncs first, however far the copy each deleted was', async () => {
        const gist = device([session('s1', 2, 20)]);
        const further = device([], dead('s1', NOW - 100, 2));
        const later = device([], dead('s1', NOW - 50, 1));
        for (const order of [
            [gist, further, later],
            [gist, later, further],
        ]) {
            const out = await rounds(...order);
            expect(out[SESSIONS]).toEqual({});
        }
    });
});

describe('uploads that stop', () => {
    const upload = async (mine, theirs) => JSON.parse((await mergeForUpload(text(mine), text(theirs))).text).stores;
    const OLD = NOW - 40 * DAY;

    test('whichever side is the local one, the upload is the same, down to its order', async () => {
        const last = (gapThrough) => ({ lastAttempt: { timestamp: 9, actionId: 1, gapThrough } });
        const one = device(
            [session('s3', 1, 100), session('s1', 3, 100, { note: 'one', gapAttempts: 2, ...last(4) })],
            { ...dead('s9', NOW - 9, 2), 'restored:s4': NOW - 8 },
            's1'
        );
        const two = device(
            [session('s1', 3, 100, { note: 'two', ...last(7) }), session('s2', 1, 100), session('s3', 1, 100)],
            { 'restored:s5': NOW - 3, ...dead('s8', NOW - 9, 2) },
            's3'
        );
        const both = JSON.stringify(await upload(one, two));
        expect(JSON.stringify(await upload(two, one))).toBe(both);
        // ...and a third device with either copy has nothing to add
        for (const other of [one, two])
            expect(await addsToRemote(text(other), text(JSON.parse(both).settings))).toBe(false);
        expect(JSON.stringify(await upload(one, JSON.parse(both).settings))).toBe(both);
    });

    test('a character nobody plays keeps an expired deletion on every device, and none of them sends it again', async () => {
        const held = device([], dead('s1', OLD, 3));
        expect(addsToRemote(text(held), text(held))).toBe(false);
        expect((await upload(held, held)).settings[GRAVES]).toEqual(dead('s1', OLD, 3));
    });

    test.each([
        ['an undone deletion', { 'restored:s1': OLD }, {}],
        [
            'the undoing before a newer deletion',
            { 'restored:s1': OLD, ...dead('s1', NOW - 5, 3) },
            dead('s1', NOW - 5, 3),
        ],
        ['the further of two deletions', { 'through:9:s1': OLD, ...dead('s1', NOW - 5, 3) }, dead('s1', NOW - 5, 3)],
    ])('%s that an older build has pruned from the gist is not put back', async (_name, mine, gist) => {
        expect(addsToRemote(text(device([], mine)), text(device([], gist)))).toBe(false);
        expect((await upload(device([], mine), device([], gist))).settings[GRAVES]).toEqual(gist);
    });

    test('what a session was kept over is still known once a further copy replaces it', async () => {
        const back = device([session('s1', 3, 100, { keptOver: NOW - 9 })]);
        const further = device([session('s1', 4, 200)]);
        for (const pair of [
            [back, further],
            [further, back],
        ]) {
            const { s1 } = (await fold(...pair))[SESSIONS];
            expect(s1).toMatchObject({ totalAttempts: 4, keptOver: NOW - 9 });
        }
    });

    test('an old undoing still goes up against the deletion it undid', async () => {
        const mine = device([session('s1', 3, 100)], { 'restored:s1': OLD });
        const { settings } = await upload(mine, device([], dead('s1', OLD - 5, 3)));
        expect(Object.keys(settings[SESSIONS])).toEqual(['s1']);
        expect(settings[GRAVES]).toEqual({ 'restored:s1': OLD });
    });

    test('how far an old deletion got still goes up where the gist only knows its time', async () => {
        const mine = device([], { ...dead('s1', OLD, 3), 'restored:s1': OLD - 5 });
        const { settings } = await upload(mine, device([session('s1', 4, OLD - 9)], { s1: OLD }));
        expect(Object.keys(settings[SESSIONS])).toEqual(['s1']);
    });
});
