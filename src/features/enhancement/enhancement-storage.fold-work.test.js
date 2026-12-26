/**
 * How much a fold of enhancement sessions works, counted rather than timed. It runs on the page's own thread, and most
 * folds have nothing to change: those must tell so without estimating, writing out or copying each session over and over.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const work = vi.hoisted(() => ({ estimates: 0, texts: 0, clones: 0 }));
vi.mock('../../utils/session-marks.js', async (importOriginal) => {
    const original = await importOriginal();
    const unrecordedRuns = (...args) => {
        work.estimates += 1;
        return original.unrecordedRuns(...args);
    };
    return { ...original, unrecordedRuns };
});
vi.mock('../../utils/stable-stringify.js', async (importOriginal) => {
    const original = await importOriginal();
    const stableStringify = (...args) => {
        work.texts += 1;
        return original.stableStringify(...args);
    };
    return { ...original, stableStringify };
});

import './enhancement-storage.js';
import { addsToRemote, mergeForUpload } from '../sync/sync-payload.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import { addCoinCost, createSession, finalizeSession, foldSessions, recordFailure } from './enhancement-session.js';

const SESSIONS = 'enhancementTracker_sessions_c1';
const GRAVES = 'enhancementTracker_sessionTombstones_c1';
const RUNNING = 'enhancementTracker_currentSession_c1';
const KEYS = [SESSIONS, GRAVES, RUNNING];
const NOW = Date.UTC(2026, 11, 24);
const COUNT = 200;
const text = (settings) => JSON.stringify({ formatVersion: 1, stores: { settings } });

/** One device's 200 runs, in eights: `'old'` merged without a record, as up to 3.105.0, `'new'` with one, or apart */
function deviceOf(merged) {
    const device = { [SESSIONS]: {}, [GRAVES]: {}, [RUNNING]: null };
    const runs = Array.from({ length: COUNT }, (_, at) => {
        vi.setSystemTime(NOW - (COUNT - at) * 3_600_000);
        const session = createSession('/items/sword', 'Sword', 2, 9);
        session.predictions = { expectedAttempts: 9, expectedProtections: 0 };
        for (let n = 0; n < 6; n += 1) {
            vi.setSystemTime(Date.now() + 1000);
            recordFailure(session, 2, 2);
            addCoinCost(session, 7);
        }
        finalizeSession(session, Date.now());
        return session;
    });
    vi.setSystemTime(NOW);
    for (let at = 0; at < COUNT; at += 8) {
        const group = runs.slice(at, at + 8);
        if (!merged) {
            for (const run of group) device[SESSIONS][run.id] = run;
            continue;
        }
        const into = foldSessions(group);
        if (merged === 'old') delete into.mergedParts;
        else for (const part of into.mergedParts) part.mergedAt = NOW - 1000;
        device[SESSIONS][into.id] = into;
        for (const run of group.slice(0, -1)) device[GRAVES][run.id] = NOW - 1000;
    }
    return device;
}

const settle = (device) => JSON.parse(mergeForUpload(text(device), text(device), null).text).stores.settings;

/** What `fold` works, for each session listed and each record of a run in one */
function workOf(fold, device) {
    Object.assign(work, { estimates: 0, texts: 0, clones: 0 });
    const clone = globalThis.structuredClone;
    vi.stubGlobal('structuredClone', (value) => {
        work.clones += 1;
        return clone(value);
    });
    fold();
    vi.unstubAllGlobals();
    const sessions = Object.values(device[SESSIONS]);
    const records = sessions.reduce((sum, session) => sum + 1 + (session.mergedParts?.length || 0), 0);
    return Object.fromEntries(Object.entries(work).map(([kind, count]) => [kind, count / records]));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('a settled history of 200 runs', () => {
    test.each([
        ['merged without a record', 'old'],
        ['merged with one', 'new'],
        ['never merged', null],
    ])('%s is folded without working on each session', (_name, merged) => {
        const device = settle(deviceOf(merged));
        const folds = {
            upload: () => {
                const { text: after, remoteAdds } = mergeForUpload(text(device), text(device), null);
                expect(remoteAdds).toBe(false);
                expect(JSON.parse(after).stores.settings).toEqual(device);
            },
            asked: () => expect(addsToRemote(text(device), text(device))).toBe(false),
            pull: () => {
                const theirs = structuredClone(device);
                for (const key of KEYS) {
                    mergeForKey('settings', key).foldPull(device[key], theirs[key], {
                        key,
                        sides: [device, theirs],
                        download: theirs,
                    });
                }
            },
        };
        for (const [name, fold] of Object.entries(folds)) {
            const { estimates, texts, clones } = workOf(fold, device);
            // One look at each for each of the three keys at most
            expect(estimates, `${name}: estimates of each`).toBeLessThanOrEqual(merged ? 3 : 0);
            expect(texts, `${name}: written out`).toBe(0);
            // The whole map once for a key, not each session
            expect(clones, `${name}: copies of each`).toBeLessThan(0.1);
        }
    });

    test('a device holding every run apart costs a bounded amount for each', () => {
        const [mine, theirs] = [deviceOf('old'), deviceOf(null)];
        const { estimates, texts, clones } = workOf(() => mergeForUpload(text(mine), text(theirs), null), theirs);
        expect(estimates).toBeLessThan(12);
        expect(texts).toBeLessThan(15);
        expect(clones).toBeLessThan(3);
    });
});
