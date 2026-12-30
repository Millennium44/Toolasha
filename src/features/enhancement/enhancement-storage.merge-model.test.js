/* global process */
/**
 * Two to four devices that each run, finish, reopen, merge and delete enhancement sessions before they sync, folded
 * through one gist in every order. Whatever the order, each run must be there once, at its furthest, with the counters
 * of the session holding it adding up, and the uploads must stop.
 *
 * MERGE_MODEL=<first seed>:<count> runs more, and counts what goes wrong.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import './enhancement-storage.js';
import { addsToRemote, mergeForUpload } from '../sync/sync-payload.js';
import {
    addCoinCost,
    addMaterialCost,
    createSession,
    finalizeSession,
    foldSessions,
    recordFailure,
    resumeSession,
} from './enhancement-session.js';

const SESSIONS = 'enhancementTracker_sessions_c1';
const GRAVES = 'enhancementTracker_sessionTombstones_c1';
const RUNNING = 'enhancementTracker_currentSession_c1';
const NOW = Date.UTC(2026, 11, 24);
const text = (settings) => JSON.stringify({ formatVersion: 1, syncScope: 'everything', stores: { settings } });

/** The runs a build up to 3.105.0 merged without a record, as they were then: what such a session holds of them */
let oldRuns = {};
/** What is merged into a session: the records it keeps, and the runs it only names */
const partsOf = (session) => {
    const parts = session.mergedParts || [];
    const names = (part) => [part.id, ...(part.mergedFrom || []), ...(part.mergedParts || []).flatMap(names)];
    const recorded = new Set(parts.flatMap(names));
    return [...parts, ...(session.mergedFrom || []).filter((id) => !recorded.has(id)).map((id) => oldRuns[id])];
};
const ownOf = (session) => partsOf(session).reduce((left, part) => left - part.totalAttempts, session.totalAttempts);
const runsIn = (session) => [session, ...partsOf(session).flatMap(runsIn)];

function randomOf(seed) {
    let state = seed >>> 0;
    return (n) => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % n;
    };
}

let clock = 0;
const tick = () => vi.setSystemTime(NOW - 86_400_000 + (clock += 1000));

function attempt(session, times) {
    for (let n = 0; n < times; n += 1) {
        tick();
        recordFailure(session, session.currentLevel, session.currentLevel);
        addCoinCost(session, 7);
        addMaterialCost(session, '/items/x', 2, 0.1);
        // Every third on a build that knows nothing of the field and carries it on
        const at = Date.now();
        if (clock % 3000) {
            const end = { level: session.currentLevel, at, ask: at % 7919, bid: null };
            session.salePrices = { start: session.salePrices?.start ?? null, end };
        }
    }
}

const act = {
    advance(device, session, random) {
        if (session.state === 'completed') act.reopen(device, session);
        attempt(session, 1 + random(4));
    },
    finish(device, session) {
        finalizeSession(session, session.lastUpdateTime);
        if (device[RUNNING] === session.id) device[RUNNING] = null;
    },
    reopen(device, session) {
        if (session.state !== 'completed') return;
        tick();
        resumeSession(session, Date.now());
        device[RUNNING] = session.id;
    },
    remove(device, session) {
        tick();
        const at = Date.now();
        delete device[SESSIONS][session.id];
        for (const run of runsIn(session)) {
            if (device[SESSIONS][run.id]) continue;
            Object.assign(device[GRAVES], { [run.id]: at, [`through:${ownOf(run)}:${run.id}`]: at });
        }
        if (device[RUNNING] === session.id) device[RUNNING] = null;
    },
    /** As the tracker does; the page may close before the deletion is written */
    merge(device, picked, random, anyWay) {
        let session = picked;
        const others = Object.values(device[SESSIONS]).filter((entry) => entry !== session);
        if (others.length === 0) return;
        const from = [others[random(others.length)]];
        if (others.length > 2 && random(3) === 0) from.push(others[(others.indexOf(from[0]) + 1) % others.length]);
        // Into the one active last, as the panel has it, unless two devices are to merge in a circle
        if (!anyWay) {
            from.push(session);
            from.sort((a, b) => a.lastUpdateTime - b.lastUpdateTime);
            session = from.pop();
        }
        tick();
        const at = Date.now();
        foldSessions([...from, session]);
        const stamp = (part) => {
            part.mergedAt = at;
            (part.mergedParts || []).forEach(stamp);
        };
        session.mergedParts.slice(-from.length).forEach(stamp);
        const lost = random(4) === 0;
        for (const gone of from) {
            delete device[SESSIONS][gone.id];
            if (device[RUNNING] === gone.id) device[RUNNING] = null;
            for (const run of lost ? [] : runsIn(gone)) {
                Object.assign(device[GRAVES], { [run.id]: at, [`through:${ownOf(run)}:${run.id}`]: at });
            }
        }
    },
};

/** What each device holds before it syncs, and what must be there once they have */
function devicesOf(seed, { deletions, circles = false, old = false }) {
    const random = randomOf(seed);
    clock = 0;
    const base = { [SESSIONS]: {}, [GRAVES]: {}, [RUNNING]: null };
    for (let n = 1; n <= 4; n += 1) {
        tick();
        const session = createSession('/items/sword', 'Sword', 2, 9);
        if (!old) session.id = `s${n}`;
        // Its forecast covers it whole, as the merge of that build leaves it to be read
        session.predictions = { expectedAttempts: 9, expectedProtections: 0 };
        if (n % 2) session.salePrices = { start: { level: 2, at: clock, ask: 5, bid: 4 }, end: null };
        attempt(session, 1 + random(6));
        if (n < 4 || random(2)) act.finish(base, session);
        else base[RUNNING] = session.id;
        base[SESSIONS][session.id] = session;
    }
    const names = ['advance', 'advance', 'finish', 'reopen', 'merge', 'merge', ...(deletions ? ['remove'] : [])];
    const deleted = new Set();
    const ids = Object.keys(base[SESSIONS]);
    oldRuns = old ? structuredClone(base[SESSIONS]) : {};
    /** A merge, or two, one into another, by the build that kept no record */
    const mergedOld = (count) => {
        const device = structuredClone(base);
        for (let at = 0; at < count; at += 1) {
            const [from, into] = [ids[at], ids[at + 1]];
            foldSessions([device[SESSIONS][from], device[SESSIONS][into]]);
            delete device[SESSIONS][into].mergedParts;
            delete device[SESSIONS][from];
            tick();
            // ...its deletion dropped since, on some
            if (random(3)) device[GRAVES][from] = Date.now();
        }
        return device;
    };
    const devices = Array.from({ length: 2 + (seed % 3) }, (_, at) => {
        const device = old && (at === 0 || random(3) === 0) ? mergedOld(1 + random(3)) : structuredClone(base);
        // One that has not heard of them all
        const gone = ids[random(4) === 0 ? random(3) : -1];
        if (gone) delete device[SESSIONS][gone];
        return device;
    });
    for (let step = 0; step < devices.length * 3; step += 1) {
        const device = devices[random(devices.length)];
        const listed = Object.values(device[SESSIONS]);
        if (listed.length === 0) continue;
        const session = listed[random(listed.length)];
        const name = names[random(names.length)];
        if (name === 'remove') for (const run of runsIn(session)) deleted.add(run.id);
        act[name](device, session, random, circles);
    }
    const furthest = {};
    for (const run of devices.flatMap((device) => Object.values(device[SESSIONS])).flatMap(runsIn)) {
        const best = (furthest[run.id] ||= { own: 0, copies: [] });
        best.own = Math.max(best.own, ownOf(run));
        best.copies.push(run);
    }
    vi.setSystemTime(NOW);
    return { devices, furthest, deleted };
}

async function fold(mine, theirs) {
    return JSON.parse((await mergeForUpload(text(mine), text(theirs))).text).stores.settings;
}

function ordersOf(count) {
    if (count === 1) return [[0]];
    return ordersOf(count - 1).flatMap((order) =>
        Array.from({ length: count }, (_, at) => [...order.slice(0, at), count - 1, ...order.slice(at)])
    );
}

/** What is wrong with one end state */
function problemsOf(state, { furthest, deleted }) {
    const wrong = [];
    const sessions = Object.values(state[SESSIONS]);
    const seen = sessions.flatMap(runsIn);
    for (const [id, { own, copies }] of Object.entries(furthest)) {
        const found = seen.filter((run) => run.id === id);
        if (found.length > 1) wrong.push(`${id} DOUBLED`);
        if (deleted.has(id)) continue;
        if (found.length === 0) wrong.push(`${id} LOST`);
        else if (ownOf(found[0]) !== own) wrong.push(`${id} SHORT ${ownOf(found[0])} of ${own}`);
        const ends = copies.filter((run) => ownOf(run) === own);
        const prices = (run) => JSON.stringify(run?.salePrices);
        if (found.length > 0 && !oldRuns[id] && !ends.some((run) => prices(run) === prices(found[0]))) {
            wrong.push(`${id} PRICES of no copy that far`);
        }
        const last = Math.max(...ends.map((run) => run.lastUpdateTime));
        const reopened = ends.some((run) => run.state !== 'completed' && run.lastUpdateTime === last);
        const closed = ends.some((run) => run.state === 'completed' && run.lastUpdateTime === last);
        if (closed && !reopened && found[0]?.state !== 'completed') wrong.push(`${id} OPEN again`);
        if (closed && reopened && found[0]?.state !== 'completed') {
            // The same last attempt: open only if one of the open copies was reopened since
            const opens = (run) => (run.pastActiveSpans || []).length;
            const most = Math.max(...ends.filter((run) => run.state === 'completed').map(opens));
            if (!ends.some((run) => run.state !== 'completed' && opens(run) > most)) wrong.push(`${id} OPEN again`);
        }
    }
    for (const session of sessions) {
        const levels = Object.values(session.attemptsPerLevel).reduce((sum, { fail }) => sum + fail, 0);
        const spent = session.totalAttempts * 7 + session.totalAttempts * 0.2;
        const sum = [levels, session.totalFailures, session.coinCount, session.materialCosts['/items/x'].count / 2];
        if (sum.some((n) => n !== session.totalAttempts) || Math.abs(session.totalCost - spent) > 1e-3) {
            wrong.push(`${session.id} counters ${sum} of ${session.totalAttempts}`);
        }
        const ids = runsIn(session).map((run) => run.id);
        if ([...(session.mergedFrom || [])].sort().join() !== ids.slice(1).sort().join())
            wrong.push(`${session.id} names`);
        if ((session.legPredictions || []).some((leg) => !ids.includes(leg.sessionId)))
            wrong.push(`${session.id} legs`);
        const starts = runsIn(session).map((run) => run.startTime);
        if (session.startTime !== Math.min(...starts)) wrong.push(`${session.id} start`);
    }
    if (state[RUNNING] && state[SESSIONS][state[RUNNING]]?.state !== 'tracking') wrong.push('RUNNING is not there');
    return wrong;
}

const shapeOf = (state) => {
    const tree = (session) => [session.id, ownOf(session), session.state, partsOf(session).map(tree).sort()];
    return JSON.stringify(Object.values(state[SESSIONS]).map(tree).sort());
};

/** The sessions listed with what each adds up to, whatever is in it */
const listOf = (state) =>
    JSON.stringify(
        Object.values(state[SESSIONS])
            .map(({ id, totalAttempts, totalCost }) => [id, totalAttempts, Math.round(totalCost)])
            .sort()
    );

async function play(seed, { most = 6, ...options }) {
    const made = devicesOf(seed, options);
    const problems = new Set();
    const shapes = new Set();
    const ends = new Set();

    const orders = ordersOf(made.devices.length);
    for (const order of orders.filter((_, at) => at % Math.ceil(orders.length / most) === 0)) {
        const held = made.devices.map((device) => structuredClone(device));
        let gist = null;
        for (let round = 0; round < 4; round += 1) {
            const remote = gist && text(gist);
            if (round > 1 && held.every((device) => !addsToRemote(text(device), remote))) break;
            for (const at of order) {
                gist = gist ? await fold(held[at], gist) : held[at];
                held[at] = structuredClone(gist);
            }
        }
        for (const at of order) {
            if (addsToRemote(text(held[at]), text(gist))) problems.add('UNSETTLED');
        }
        for (const line of problemsOf(gist, made)) problems.add(line);
        // One heard before comes back as it was then: it may tell of a merge that gave way, and no more
        const late = made.devices[order[0]];
        const after = await fold(late, gist);
        for (const line of problemsOf(after, made)) problems.add(`late ${line}`);
        if (addsToRemote(text(after), text(await fold(after, after)))) problems.add('late UNSETTLED');

        shapes.add(shapeOf(gist));
        ends.add(listOf(gist));
    }
    return { problems: [...problems], shapes: shapes.size, ends: ends.size };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('every order of syncing keeps each run once, at its furthest', () => {
    test.each([
        ['merges into the later session', {}],
        ['with deletions', { deletions: true }],
        ['two devices merging in a circle', { deletions: true, circles: true }],
        ['starting with merges of a build that kept no record', { old: true }],
        ['starting with such merges, with deletions', { old: true, deletions: true }],
    ])('%s', async (_name, options) => {
        for (const seed of [1, 2, 5]) {
            expect((await play(seed, { ...options, most: 2 })).problems, `seed ${seed}`).toEqual([]);
        }
    });
});

describe.runIf(process.env.MERGE_MODEL)('many (MERGE_MODEL=first:count)', () => {
    test('counted', async () => {
        const [first, count] = process.env.MERGE_MODEL.split(':').map(Number);
        for (const [deletions, circles, old] of [
            [false, false, false],
            [true, false, false],
            [true, true, false],
            [false, false, true],
            [true, false, true],
        ]) {
            const found = {};
            for (let seed = first; seed < first + count; seed += 1) {
                const { problems, shapes, ends } = await play(seed, { deletions, circles, old });
                const kinds = new Set(problems.map((line) => line.replace(/s(ession_)?\d+ |[\d,.]+/g, '')));
                // Which session a run ends in may differ with the order, where merges contradict each other
                if (shapes > 1) kinds.add('ORDER matters');
                if (ends > 1) kinds.add('ORDER changes a total listed');
                for (const kind of kinds) (found[kind] ||= []).push(seed);
            }
            const lines = Object.entries(found).map(
                ([kind, seeds]) => `  ${kind}: ${seeds.length} (${seeds.slice(0, 5)})`
            );
            process.stdout.write(
                `\ndeletions ${deletions} circles ${circles} old ${old}, ${count} seeds\n${lines.join('\n')}\n`
            );
        }
    }, 600_000);
});
