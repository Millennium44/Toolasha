/**
 * Sessions merged by a build that kept no record of the runs (up to 3.105.0): the merged session names them, and holds
 * their sum. What a fold may take out of it, or put into another copy of it, is what each run had made when merged,
 * never what a copy of it has made since.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import './enhancement-storage.js';
import { mergeForUpload, addsToRemote } from '../sync/sync-payload.js';
import { hides, ownAttemptsOf, readMarks, unrecordedRuns } from '../../utils/session-marks.js';
import {
    addCoinCost,
    addMaterialCost,
    addProtectionCost,
    createSession,
    finalizeSession,
    foldSessions,
    recordFailure,
    recordSuccess,
    resumeSession,
} from './enhancement-session.js';

const SESSIONS = 'enhancementTracker_sessions_c1';
const GRAVES = 'enhancementTracker_sessionTombstones_c1';
const RUNNING = 'enhancementTracker_currentSession_c1';
const T0 = Date.UTC(2026, 11, 20);
const NOW = Date.UTC(2026, 11, 24);
const DAY = 86_400_000;
const text = (settings) => JSON.stringify({ formatVersion: 1, stores: { settings } });

const forecast = (n) => ({ expectedAttempts: n, expectedAttemptsExact: n, expectedProtections: 1 });

/** `n` attempts a minute apart, going up and down some levels; what one costs says which run made it */
function enhance(session, n, price) {
    for (let i = 0; i < n; i += 1) {
        vi.setSystemTime(Date.now() + 60_000);
        const { currentLevel: level } = session;
        if (i % 9 < 5 && level < 12) recordSuccess(session, level, level + 1);
        else recordFailure(session, level, Math.max(0, level - 1));
        if (i % 5 === 0) addProtectionCost(session, '/items/mirror_of_protection', price * 3);
        addMaterialCost(session, '/items/essence', 4, price);
        addCoinCost(session, 100);
        session.totalXP += 10;
    }
}

/** A session as the tracker starts it, its id its start time */
function run(day, n, { price = 10, predicted = true, open = false } = {}) {
    vi.setSystemTime(T0 + day * DAY);
    const session = createSession('/items/sword', 'Sword', 0, 20, 5);
    if (predicted) session.predictions = forecast(50);
    enhance(session, n, price);
    if (!open) finalizeSession(session, session.lastUpdateTime);
    vi.setSystemTime(NOW);
    return session;
}

/** More attempts on a run that had ended, a day later */
function goOn(session, n, { day = 3, price = 10, predicted = true } = {}) {
    const next = structuredClone(session);
    vi.setSystemTime(T0 + day * DAY);
    if (next.state === 'completed') {
        resumeSession(next);
        if (predicted) next.predictions = forecast(40);
    }
    enhance(next, n, price);
    vi.setSystemTime(NOW);
    return next;
}

/** What 3.105.0 leaves of a merge: no parts, only its own offline gaps, and one plain time for each session gone */
function oldMerge(runs, at = NOW - DAY) {
    const copies = structuredClone(runs);
    const own = copies.at(-1).offlineGaps;
    const merged = foldSessions(copies);
    delete merged.mergedParts;
    if (own) merged.offlineGaps = own;
    else delete merged.offlineGaps;
    return { merged, graves: Object.fromEntries(runs.slice(0, -1).map(({ id }) => [id, at])) };
}

const device = (sessions, graves = {}) => ({
    [SESSIONS]: Object.fromEntries(sessions.map((entry) => [entry.id, structuredClone(entry)])),
    [GRAVES]: { ...graves },
    [RUNNING]: null,
});
const upload = async (mine, theirs) =>
    JSON.parse((await mergeForUpload(text(mine), text(theirs))).text).stores.settings;

/** The devices through one gist in the order given until nothing moves, then each as it was at first once more */
async function settle(...devices) {
    let gist = structuredClone(devices[0]);
    for (let round = 0; round < 3; round += 1) for (const held of devices) gist = await upload(held, gist);
    for (const held of devices) {
        expect(addsToRemote(text(held), text(gist))).toBe(false);
        const pulled = await upload(gist, held);
        expect(addsToRemote(text(pulled), text(gist))).toBe(false);
    }
    return gist;
}

const orders = (list) =>
    list.length < 2
        ? [list]
        : list.flatMap((first, at) => orders(list.filter((_, i) => i !== at)).map((rest) => [first, ...rest]));

/** What the sessions listed add up to: nothing here looks at how a session says what is in it */
function sums(sessions) {
    const add = (pick) => sessions.reduce((sum, entry) => sum + (pick(entry) || 0), 0);
    const levels = {};
    for (const entry of sessions)
        for (const [level, tally] of Object.entries(entry.attemptsPerLevel))
            levels[level] = (levels[level] || 0) + tally.success + tally.fail;
    return {
        attempts: add((entry) => entry.totalAttempts),
        scored: add((entry) => entry.totalSuccesses + entry.totalFailures),
        coins: add((entry) => entry.coinCount),
        essence: add((entry) => entry.materialCosts['/items/essence']?.count),
        cost: Math.round(add((entry) => entry.totalCost)),
        levels,
    };
}
const listed = (held) => Object.values(held[SESSIONS]);

/** Every order ends with these sessions at these attempts, and with what these runs add up to */
async function expectEverywhere(devices, totals, runs) {
    for (const order of orders(devices)) {
        const end = await settle(...order);
        expect(Object.fromEntries(listed(end).map((entry) => [entry.id, entry.totalAttempts]))).toEqual(totals);
        expect(sums(listed(end))).toEqual(sums(runs));
    }
}

let X;
let Y;
let merged;
let graves;
let failed;
beforeEach(() => {
    vi.useFakeTimers();
    // A merge that throws is caught by the sync, which keeps the gist's copy
    failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    X = run(0, 20);
    Y = run(1, 100, { price: 17, open: true });
    ({ merged, graves } = oldMerge([X, Y]));
});
afterEach(() => {
    expect(failed).not.toHaveBeenCalled();
    failed.mockRestore();
    vi.useRealTimers();
});

describe('a merge that kept no record of the runs', () => {
    test('says what each run had made when it was merged', () => {
        expect(merged).toMatchObject({ totalAttempts: 120, mergedFrom: [X.id] });
        expect(unrecordedRuns(merged).get(X.id)).toMatchObject({ attempts: 20, exact: true });
        expect(ownAttemptsOf(merged)).toBe(100);
    });

    test.each([
        ['resumed, on a forecast of its own', () => goOn(X, 10)],
        ['resumed at another price', () => goOn(X, 10, { price: 90 })],
        ['in the same stretch, not ended there yet', () => goOn({ ...X, state: 'tracking', endTime: null }, 10)],
        ['resumed twice', () => goOn(goOn(X, 4), 6, { day: 3.5 })],
    ])('counts the run at its furthest where it went on elsewhere: %s', async (_how, further) => {
        const X30 = further();
        await expectEverywhere([device([merged], graves), device([X30])], { [Y.id]: 130 }, [X30, Y]);
        // Also where the deletion the merge wrote has long been dropped
        await expectEverywhere([device([merged]), device([X30])], { [Y.id]: 130 }, [X30, Y]);
    });

    test('never takes attempts out of the session’s own run', async () => {
        for (const order of orders([device([merged], graves), device([goOn(X, 10)])])) {
            const [session] = listed(await settle(...order));
            expect(ownAttemptsOf(session)).toBe(100);
        }
    });

    test('stays the very same session where no copy knows more', async () => {
        merged.gapAttempts = 9;
        for (const other of [device([merged], graves), device([]), device([], graves)]) {
            const end = await settle(device([merged], graves), other);
            expect(listed(end)).toEqual([JSON.parse(JSON.stringify(merged))]);
        }
    });

    test('takes a gap another copy of it counted, and nothing else', async () => {
        merged.gapAttempts = 9;
        const counted = { ...merged, gapAttempts: 14 };
        for (const order of orders([device([merged], graves), device([counted], graves)])) {
            expect(listed(await settle(...order))).toEqual([JSON.parse(JSON.stringify(counted))]);
        }
    });

    test('a copy of the run as it was merged is the record of it, exactly', async () => {
        const [session] = listed(await settle(device([merged], graves), device([X, Y])));
        expect(session.mergedParts).toHaveLength(1);
        expect(session.mergedParts[0]).toMatchObject(JSON.parse(JSON.stringify(X)));
        await expectEverywhere([device([merged], graves), device([X, Y])], { [Y.id]: 120 }, [X, Y]);
        await expectEverywhere([device([merged], graves), device([X, Y]), device([goOn(X, 10)])], { [Y.id]: 130 }, [
            goOn(X, 10),
            Y,
        ]);
    });

    test('a copy of the run from before it was merged changes nothing', async () => {
        const early = run(0, 15, { open: true });
        await expectEverywhere([device([merged], graves), device([early])], { [Y.id]: 120 }, [X, Y]);
    });

    test('a copy of the session that went on without the run gets it, wherever a copy of the run is', async () => {
        for (const n of [2, 30]) {
            const further = goOn(Y, n, { price: 17 });
            const total = { [Y.id]: 120 + n };
            await expectEverywhere([device([merged], graves), device([X, further])], total, [X, further]);
            // No copy of the run is anywhere: what it cost is still told by its stretch of time
            await expectEverywhere([device([merged], graves), device([further])], total, [X, further]);
            const both = [goOn(X, 10), further];
            await expectEverywhere([device([merged], graves), device(both)], { [Y.id]: 130 + n }, both);
        }
    });

    test('the merged session going on itself keeps the run as it was', async () => {
        const further = goOn(merged, 5, { price: 17 });
        const X30 = goOn(X, 10);
        await expectEverywhere([device([further], graves), device([X30])], { [Y.id]: 135 }, [
            X30,
            goOn(Y, 5, { price: 17 }),
        ]);
    });

    test('one closed elsewhere at its last attempt is not open again for the run in it', async () => {
        const closed = { ...structuredClone(Y), state: 'completed', endTime: Y.lastUpdateTime };
        for (const order of orders([device([merged], graves), device([closed])])) {
            const [session] = listed(await settle(...order));
            expect(session).toMatchObject({ state: 'completed', totalAttempts: 120 });
        }
    });

    test('deleted with it, the run stays deleted; deleted on its own, it stays in it', async () => {
        const at = NOW - 1000;
        const [own, inside] = [ownAttemptsOf(merged), 20];
        const now = { [Y.id]: at, [`through:${own}:${Y.id}`]: at, [X.id]: at, [`through:${inside}:${X.id}`]: at };
        for (const order of orders([device([merged], graves), device([], now)]))
            expect(listed(await settle(...order))).toEqual([]);
        // ...by a build that writes a plain time, one tab still having stored the session after it
        const plain = { ...graves, [Y.id]: at };
        for (const order of orders([device([merged], plain), device([], plain)]))
            expect(listed(await settle(...order))).toEqual([]);
        const alone = { [X.id]: at, [`through:20:${X.id}`]: at };
        await expectEverywhere([device([merged], graves), device([], alone)], { [Y.id]: 120 }, [X, Y]);
        // One that went on is there on its own once the session it was in is deleted
        const X30 = goOn(X, 10);
        await expectEverywhere([device([merged], graves), device([X30], now)], { [X.id]: 30 }, [X30]);
    });

    test('a deletion of the session as it was hides the merged one, and no copy that went further', () => {
        const marks = readMarks({ [Y.id]: 5, [`through:100:${Y.id}`]: 5 });
        expect(hides(marks.get(Y.id), merged)).toBe(true);
        expect(hides(marks.get(Y.id), goOn(merged, 1))).toBe(false);
    });
});

describe('a session merged into while it ran without a forecast', () => {
    test('holds the run as it was, however far it went on', async () => {
        const plain = run(1, 100, { price: 17, open: true, predicted: false });
        const old = oldMerge([X, plain]);
        const further = goOn(old.merged, 40, { price: 17 });
        expect(unrecordedRuns(further).get(X.id)).toMatchObject({ attempts: 20, exact: true });
        const X30 = goOn(X, 10);
        await expectEverywhere([device([further], old.graves), device([X30])], { [plain.id]: 170 }, [
            X30,
            goOn(plain, 40, { price: 17 }),
        ]);
    });
});

describe('merged again, one into another', () => {
    let Z;
    beforeEach(() => {
        Z = run(2, 7, { price: 5 });
        Y = { ...Y, state: 'completed', endTime: Y.lastUpdateTime };
    });

    test.each(['both times by the old build', 'the second time by this one'])('%s', async (_name) => {
        const first = oldMerge([X, Y]);
        const second = oldMerge([first.merged, Z]);
        let chain = second.merged;
        if (_name.startsWith('the')) {
            chain = foldSessions(structuredClone([first.merged, Z]));
            chain.mergedParts[0].mergedAt = NOW - DAY;
        }
        const marks = { ...first.graves, ...second.graves };
        // It puts one time on the session it merged away and on the run in it
        if (chain.mergedParts)
            Object.assign(marks, {
                [X.id]: NOW - DAY,
                [`through:20:${X.id}`]: NOW - DAY,
                [`through:100:${Y.id}`]: NOW - DAY,
            });
        expect(chain.totalAttempts).toBe(127);
        expect(ownAttemptsOf(chain)).toBe(7);
        const mine = device([chain], marks);
        const [X30, Y110, Z9] = [goOn(X, 10), goOn(Y, 10, { price: 17 }), goOn(Z, 2, { price: 5 })];
        for (const [other, runs] of [
            [device([]), [X, Y, Z]],
            [device([X, Y, Z]), [X, Y, Z]],
            [device([first.merged, Z], first.graves), [X, Y, Z]],
            [device([X30, Y, Z]), [X30, Y, Z]],
            [device([X30]), [X30, Y, Z]],
            [device([Y110]), [X, Y110, Z]],
            [device([X30, Y110, Z9]), [X30, Y110, Z9]],
            [device([goOn(first.merged, 10, { price: 17 })], first.graves), [X, Y110, Z]],
        ]) {
            const total = runs.reduce((sum, entry) => sum + entry.totalAttempts, 0);
            await expectEverywhere([mine, other], { [Z.id]: total }, runs);
        }
    });
});

describe('a merge whose forecasts do not cover every attempt', () => {
    /** Resumed without a forecast after one with: the merge kept no leg for the attempts after it */
    const gappy = () => goOn(run(0, 12), 8, { day: 0.5, predicted: false });

    test('takes the run by its stretches of time where a copy has them', async () => {
        const X20 = { ...gappy(), state: 'completed' };
        X20.endTime = X20.lastUpdateTime;
        const old = oldMerge([X20, Y]);
        expect(unrecordedRuns(old.merged).get(X20.id).exact).toBe(false);
        await expectEverywhere([device([old.merged], old.graves), device([X20, Y])], { [Y.id]: 120 }, [X20, Y]);
    });

    test('otherwise by what they cost: the total is out by what that estimate is, and the same in any order', async () => {
        const X20 = { ...gappy(), state: 'completed' };
        X20.endTime = X20.lastUpdateTime;
        const old = oldMerge([X20, Y]);
        const { attempts } = unrecordedRuns(old.merged).get(X20.id);
        expect(Math.abs(attempts - 20)).toBeLessThanOrEqual(8);
        const X30 = goOn(X20, 10);
        const ends = [];
        for (const order of orders([device([old.merged], old.graves), device([X30])])) {
            const [session, ...rest] = listed(await settle(...order));
            expect(rest).toEqual([]);
            ends.push(session.totalAttempts);
        }
        expect(ends).toEqual([150 - attempts, 150 - attempts]);
    });
});
