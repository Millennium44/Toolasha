/**
 * The talisman orb-cost solves in a worker (#985): the page runs no solve step, the answers are the in-page path's
 * to the last digit, and the solver's bookkeeping (solve count, limit, Stop) reads the same either way.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import { TALISMAN_INFO, REROLL_MODIFIERS, ORB_ITEMS, talismanRow } from '../__fixtures__/talisman-reroll.js';

vi.mock('./talisman-reroll-solver.js', async (importOriginal) => {
    const original = await importOriginal();
    return { ...original, solveSteps: vi.fn(original.solveSteps) };
});

const { advise, buildProblem, solve, solveSteps, unpackSolution } = await import('./talisman-reroll-solver.js');
const { OrbCostSolver } = await import('./talisman-orb-costs.js');
const { createOrbWorkerHandler } = await import('./talisman-orb-worker-entry.js');
const { createOrbCostWorker } = await import('./talisman-orb-worker.js');

const COMBAT = '/talisman_types/combat';
const H = (key) => `/talisman_modifiers/${key}`;
const line = (key, grade) => ({ hrid: H(key), grade });
const weights = {};
for (const hrid of [...Object.keys(TALISMAN_INFO.rerollInputMap), TALISMAN_INFO.lockInputItemHrid]) {
    weights[hrid] = ORB_ITEMS[hrid].sellPrice;
}
const solver = (extra = {}) =>
    new OrbCostSolver({
        info: TALISMAN_INFO,
        modifierDetailMap: REROLL_MODIFIERS,
        scale: { weights, prices: {}, scale: 'itemValue' },
        yieldNow: async () => {},
        ...extra,
    });

/**
 * The worker's own handler, run in this process behind a structured clone each way, as the worker boundary is.
 * @returns {Object} A remote, plus `requests` (what the page sent)
 */
function inProcessRemote() {
    const waiting = new Map();
    let nextId = 0;
    const handle = createOrbWorkerHandler(
        (reply) => {
            const copy = structuredClone(reply);
            // A heartbeat is not an answer
            if (copy.progress) return;
            waiting.get(copy.id)?.(copy);
            waiting.delete(copy.id);
        },
        { yieldNow: async () => {} }
    );
    return {
        requests: [],
        onReset: null,
        init(tables) {
            handle(structuredClone({ type: 'init', tables }));
        },
        request(message) {
            this.requests.push(message);
            return new Promise((resolve) => {
                const id = ++nextId;
                waiting.set(id, resolve);
                handle(structuredClone({ type: 'cost', id, ...message }));
            });
        },
        dispose: vi.fn(),
    };
}

const JUNK = talismanRow(1, [line('armor', 1), line('tenacity', 1), line('max_hitpoints', 1), line('hp_regen', 1)]);
// Four kinds of line, one a Special: the largest solve a whole-target cost asks for
const FOUR_KINDS = ['armor', 'critical_damage', 'critical_rate', 'smite'].map((k, i) => ({
    hrid: H(k),
    minGrade: [3, 2, 1, 3][i],
}));

/** Requests of every kind: renamed shapes, duplicates, a Special line, the largest four-line target, owned and met */
const REQUESTS = [
    ['fresh', [{ hrid: H('armor'), minGrade: 3 }]],
    ['fresh', [{ hrid: H('critical_damage'), minGrade: 3 }]],
    ['fresh', [{ hrid: H('armor'), minGrade: 3 }]],
    ['fresh', [{ hrid: H('smite'), minGrade: 3 }]],
    [
        'fresh',
        [
            { hrid: H('critical_rate'), minGrade: 2 },
            { hrid: H('armor'), minGrade: 1 },
        ],
    ],
    ['owned', [{ hrid: H('critical_damage'), minGrade: 3 }], JUNK],
    ['owned', [{ hrid: H('armor'), minGrade: 3 }], talismanRow(2, [line('armor', 4)])],
    ['owned', [{ hrid: H('critical_damage'), minGrade: 3 }], talismanRow(3, [line('armor', 2), line('smite', 1)])],
    // A locked line, and a pending roll the advice weighs against the current lines (both cross to the worker)
    [
        'owned',
        [{ hrid: H('critical_damage'), minGrade: 3 }],
        talismanRow(4, [line('critical_damage', 2), line('armor', 1), line('tenacity', 1), line('hp_regen', 1)], {
            lockedModifierHrid: H('critical_damage'),
        }),
    ],
    [
        'owned',
        [{ hrid: H('critical_damage'), minGrade: 3 }],
        talismanRow(5, [line('critical_damage', 2), line('armor', 1), line('tenacity', 1), line('hp_regen', 1)], {
            pendingModifiers: [line('critical_damage', 1), line('armor', 2), line('tenacity', 1), line('hp_regen', 1)],
        }),
    ],
    ['fresh', FOUR_KINDS],
    ['owned', FOUR_KINDS, JUNK],
];

async function runAll(s) {
    const out = [];
    for (const [op, targets, talisman] of REQUESTS) {
        out.push(op === 'fresh' ? await s.freshCost(COMBAT, targets) : await s.ownedCost(talisman, targets));
    }
    return out;
}

afterEach(() => {
    vi.useRealTimers();
    solveSteps.mockClear();
});

describe('orb costs solved in the worker', () => {
    test('every answer equals the in-page answer exactly, and the solve count is the same', async () => {
        const page = solver();
        const expected = await runAll(page);
        const remote = inProcessRemote();
        const viaWorker = solver({ remote });
        const actual = await runAll(viaWorker);
        expect(actual).toEqual(expected);
        expect(viaWorker.solves).toBe(page.solves);
        // The page sent the solved shapes once each, and asked again only for the ones it already had solved
        expect(remote.requests.length).toBe(REQUESTS.length);
        expect(expected.every((cost) => cost.limits && cost.upperBound === false)).toBe(true);
        expect(expected.some((cost) => cost?.status === 'met')).toBe(true);
        // The locked-line and pending-roll talismans were really priced (not two nulls agreeing)
        expect(expected[8]).not.toBeNull();
        expect(expected[9]?.status).toMatch(/accept|discard/);
        // The four-line target is solved twice (page, then worker): about 3 s alone, more beside other suites
    }, 30_000);

    test('with a worker, no solve step runs on the page', async () => {
        const remote = {
            init: vi.fn(),
            request: vi.fn(async () => ({
                result: {
                    value: 600000,
                    counts: { '/items/reforging_orb': 2 },
                    limitFields: { gradeClamped: false, clampGrade: 6, mutationLeftOut: false },
                },
            })),
            dispose: vi.fn(),
        };
        const s = solver({ remote });
        const cost = await s.freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        expect(solveSteps).not.toHaveBeenCalled();
        expect(remote.request).toHaveBeenCalledTimes(1);
        expect(cost).toMatchObject({ orbs: 2, counts: { '/items/reforging_orb': 2 }, fresh: true, upperBound: false });
        expect(s.solves).toBe(1);
    });

    test('the solve limit and the progress hook count new shapes only, as in the page', async () => {
        const s = solver({ remote: inProcessRemote(), maxSolves: 1 });
        const seen = [];
        s.onSolve = (solves, max) => seen.push([solves, max]);
        await s.freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        // Same shape: the worker's cache, no new solve
        expect(await s.freshCost(COMBAT, [{ hrid: H('critical_damage'), minGrade: 3 }])).not.toBeNull();
        expect(await s.freshCost(COMBAT, [{ hrid: H('smite'), minGrade: 3 }])).toBeNull();
        expect(s.limited).toBe(true);
        expect(seen).toEqual([[1, 1]]);
    });

    test('a shape with nothing to solve is remembered as such, not asked for again', async () => {
        const remote = inProcessRemote();
        const s = solver({ remote });
        const impossible = [{ hrid: H('no_such_line'), minGrade: 3 }];
        expect(await s.freshCost(COMBAT, impossible)).toBeNull();
        expect(await s.freshCost(COMBAT, impossible)).toBeNull();
        expect(remote.requests.length).toBe(1);
        expect(s.solves).toBe(1);
    });

    test('a worker that fails hands the request to the page, which answers it the same, counted once', async () => {
        const expected = await solver().freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        const remote = { init: vi.fn(), request: vi.fn(async () => ({ error: 'blocked' })), dispose: vi.fn() };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const s = solver({ remote });
        expect(await s.freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }])).toEqual(expected);
        expect(s.solves).toBe(1);
        expect(s.remote).toBeNull();
        expect(remote.dispose).toHaveBeenCalled();
        // Later requests solve in the page without asking the gone worker
        await s.freshCost(COMBAT, [{ hrid: H('smite'), minGrade: 3 }]);
        expect(remote.request).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });

    test('a worker let go (idle) is forgotten: the next request solves again and counts', async () => {
        const remote = inProcessRemote();
        const s = solver({ remote });
        await s.freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        remote.onReset();
        await s.freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        expect(s.solves).toBe(2);
    });
});

describe('a whole solution solved in the worker', () => {
    const problemOf = (targets, need, lineCount, addLine = null) => {
        const built = buildProblem({
            talismanTypeHrid: COMBAT,
            lineCount,
            targets,
            need,
            info: TALISMAN_INFO,
            modifierDetailMap: REROLL_MODIFIERS,
            weights,
            addLine,
        });
        expect(built.status).toBe('ok');
        return built.problem;
    };
    /** What the page receives: the reply cloned with its buffers handed over, as postMessage does */
    const crossing = async (message, during) => {
        const replies = [];
        const handle = createOrbWorkerHandler((reply, transfer) => {
            replies.push(structuredClone(reply, { transfer: transfer || [] }));
        });
        handle(structuredClone(message));
        during?.(handle);
        await vi.waitFor(() => expect(replies.some((r) => !r.progress)).toBe(true));
        return replies.find((r) => !r.progress);
    };

    test('advises exactly as one solved in the page, adds and their upper layers included', async () => {
        const targets = [
            { hrid: H('critical_damage'), minGrade: 3 },
            { hrid: H('armor'), minGrade: 3 },
            { hrid: H('tenacity'), minGrade: 2, required: true },
        ];
        const cores = { '/items/basic_talisman_core': 50, '/items/advanced_talisman_core': 200 };
        for (const addLine of [null, { coreWeights: cores }, { coreWeights: {} }]) {
            const problem = problemOf(targets, 2, 2, addLine);
            const here = solve(problem);
            const { result } = await crossing({ type: 'cost', id: 1, op: 'solve', problem });
            const there = unpackSolution(result);
            expect(there.stateCount).toBe(here.stateCount);
            for (const lines of [
                [line('armor', 2), line('smite', 1)],
                [line('tenacity', 2), line('hp_regen', 5)],
                [line('critical_damage', 3), line('armor', 6)],
            ]) {
                for (const lockedModifierHrid of ['', lines[0].hrid]) {
                    const row = talismanRow(1, lines, { lockedModifierHrid });
                    expect(advise(there, row, targets, 2)).toEqual(advise(here, row, targets, 2));
                }
            }
            for (let layer = here, other = there; layer; layer = layer.upper, other = other.upper) {
                for (const [key, index] of layer.stateIndex) expect(other.stateIndex.get(key)).toBe(index);
                expect(other.stateIndex.get(-1)).toBeUndefined();
            }
        }
    });

    test('cancelled while it waits its turn: says so and solves nothing', async () => {
        const problem = problemOf([{ hrid: H('armor'), minGrade: 3 }], 1, 2);
        const reply = await crossing({ type: 'cost', id: 4, op: 'solve', problem }, (handle) =>
            handle({ type: 'cancel', id: 4 })
        );
        expect(reply).toEqual({ id: 4, cancelled: true });
    });
});

/** A stand-in Worker: records what the page posts, and replies when the test says */
class FakeWorker {
    static made = [];
    constructor(url) {
        this.url = url;
        this.posted = [];
        this.terminated = false;
        FakeWorker.made.push(this);
    }
    postMessage(message) {
        this.posted.push(message);
    }
    terminate() {
        this.terminated = true;
    }
    reply(data) {
        this.onmessage?.({ data });
    }
}

describe('the worker manager', () => {
    afterEach(() => {
        FakeWorker.made = [];
    });

    test('nothing to run a worker with: no remote, the solver solves in the page', () => {
        expect(createOrbCostWorker({ script: 'x', WorkerClass: undefined })).toBeNull();
        expect(createOrbCostWorker({ script: undefined, WorkerClass: FakeWorker })).toBeNull();
    });

    test('starts on the first request with the tables, answers by id, and goes after a quiet minute', async () => {
        vi.useFakeTimers();
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker, idleMs: 60_000 });
        remote.onReset = vi.fn();
        remote.init({ info: 1 });
        expect(FakeWorker.made).toHaveLength(0);
        const pending = remote.request({ op: 'fresh' }, () => false);
        const worker = FakeWorker.made[0];
        expect(worker.posted[0]).toEqual({ type: 'init', tables: { info: 1 } });
        expect(worker.posted[1]).toMatchObject({ type: 'cost', id: 1, op: 'fresh' });
        worker.reply({ id: 1, result: { value: 3 } });
        expect(await pending).toEqual({ id: 1, result: { value: 3 } });
        vi.advanceTimersByTime(59_000);
        expect(worker.terminated).toBe(false);
        vi.advanceTimersByTime(2_000);
        expect(worker.terminated).toBe(true);
        expect(remote.onReset).toHaveBeenCalledTimes(1);
    });

    test('by default the worker and its solutions stay while the solver lives (a long sim between costs)', async () => {
        vi.useFakeTimers();
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker });
        remote.onReset = vi.fn();
        const pending = remote.request({ op: 'fresh' }, () => false);
        FakeWorker.made[0].reply({ id: 1, result: { value: 3 } });
        await pending;
        vi.advanceTimersByTime(60 * 60_000);
        expect(FakeWorker.made[0].terminated).toBe(false);
        expect(remote.onReset).not.toHaveBeenCalled();
    });

    test('Stop while a solve runs: the request settles cancelled and the worker is told', async () => {
        vi.useFakeTimers();
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker, pollMs: 50 });
        let stop = false;
        const pending = remote.request({ op: 'fresh' }, () => stop);
        stop = true;
        vi.advanceTimersByTime(60);
        expect(await pending).toEqual({ id: 1, cancelled: true });
        expect(FakeWorker.made[0].posted.at(-1)).toEqual({ type: 'cancel', id: 1 });
        // The worker stays for the next request (its cache is the solver's)
        expect(FakeWorker.made[0].terminated).toBe(false);
    });

    test('a worker error settles every open request with the error and resets the solver', async () => {
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker });
        remote.onReset = vi.fn();
        const a = remote.request({ op: 'fresh' }, () => false);
        const b = remote.request({ op: 'owned' }, () => false);
        FakeWorker.made[0].onerror({ message: 'CSP', preventDefault() {} });
        expect(await a).toMatchObject({ error: 'CSP' });
        expect(await b).toMatchObject({ error: 'CSP' });
        expect(FakeWorker.made[0].terminated).toBe(true);
        expect(remote.onReset).toHaveBeenCalled();
    });

    test('a worker that cannot start answers with an error instead of hanging', async () => {
        class Refused {
            constructor() {
                throw new Error('blocked by policy');
            }
        }
        const remote = createOrbCostWorker({ script: '//', WorkerClass: Refused });
        expect(await remote.request({ op: 'fresh' }, () => false)).toEqual({ error: 'blocked by policy' });
    });

    test('dispose settles open requests as cancelled and stops the worker', async () => {
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker });
        const pending = remote.request({ op: 'fresh' }, () => false);
        remote.dispose();
        expect(await pending).toEqual({ id: 1, cancelled: true });
        expect(FakeWorker.made[0].terminated).toBe(true);
    });

    test('a worker killed without an error event: after 30 s of silence the request falls back to the page', async () => {
        vi.useFakeTimers();
        const expected = await solver().freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker });
        const s = solver({ remote });
        const cost = s.freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        await vi.advanceTimersByTimeAsync(29_000);
        expect(FakeWorker.made[0].terminated).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(FakeWorker.made[0].terminated).toBe(true);
        expect(await cost).toEqual(expected);
        expect(s.remote).toBeNull();
        expect(s.solves).toBe(1);
        warn.mockRestore();
    });

    test('heartbeats keep a long solve alive; the answer stops the watchdog', async () => {
        vi.useFakeTimers();
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker });
        remote.onReset = vi.fn();
        const pending = remote.request({ op: 'fresh' }, () => false);
        const worker = FakeWorker.made[0];
        for (let i = 0; i < 6; i++) {
            vi.advanceTimersByTime(20_000);
            worker.reply({ id: 1, progress: true });
        }
        expect(worker.terminated).toBe(false);
        worker.reply({ id: 1, result: { value: 3 } });
        expect(await pending).toEqual({ id: 1, result: { value: 3 } });
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(60 * 60_000);
        expect(worker.terminated).toBe(false);
        expect(remote.onReset).not.toHaveBeenCalled();
    });

    test('Stop and dispose leave no timer behind', async () => {
        vi.useFakeTimers();
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker });
        let stop = false;
        const stopped = remote.request({ op: 'fresh' }, () => stop);
        stop = true;
        vi.advanceTimersByTime(60);
        await stopped;
        expect(vi.getTimerCount()).toBe(0);
        const open = remote.request({ op: 'fresh' }, () => false);
        remote.dispose();
        await open;
        expect(vi.getTimerCount()).toBe(0);
    });

    test('an unreadable message from the worker fails it like an error', async () => {
        const remote = createOrbCostWorker({ script: '//', WorkerClass: FakeWorker });
        const pending = remote.request({ op: 'fresh' }, () => false);
        FakeWorker.made[0].onmessageerror({});
        expect(await pending).toMatchObject({ error: expect.any(String) });
        expect(FakeWorker.made[0].terminated).toBe(true);
    });
});

describe('the worker handler', () => {
    test('a cancel stops a solve between slices, and the shape is not kept half-done', async () => {
        const replies = [];
        let t = 0;
        const handle = createOrbWorkerHandler((reply) => replies.push(reply), {
            now: () => (t += 100),
            yieldNow: async () => handle({ type: 'cancel', id: 1 }),
        });
        handle({ type: 'init', tables: { info: TALISMAN_INFO, modifierDetailMap: REROLL_MODIFIERS, weights } });
        handle({
            type: 'cost',
            id: 1,
            op: 'fresh',
            typeHrid: COMBAT,
            n: 4,
            targets: [{ hrid: H('armor'), minGrade: 3 }],
        });
        handle({
            type: 'cost',
            id: 2,
            op: 'fresh',
            typeHrid: COMBAT,
            n: 4,
            targets: [{ hrid: H('armor'), minGrade: 3 }],
        });
        const answers = () => replies.filter((reply) => !reply.progress);
        await vi.waitFor(() => expect(answers()).toHaveLength(2));
        expect(answers()[0]).toEqual({ id: 1, cancelled: true });
        // Solved from the start for the next request, not read from a half-built cache
        const expected = await solver().freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        expect(answers()[1].result.value / 300000).toBeCloseTo(expected.orbs, 12);
        // The second solve sent a heartbeat after each slice
        expect(replies.filter((reply) => reply.id === 2 && reply.progress).length).toBeGreaterThan(0);
    });

    test('a request that throws answers with its error and the next request still runs', async () => {
        const replies = [];
        const handle = createOrbWorkerHandler((reply) => replies.push(reply), { yieldNow: async () => {} });
        handle({ type: 'init', tables: { info: TALISMAN_INFO, modifierDetailMap: REROLL_MODIFIERS, weights } });
        handle({ type: 'cost', id: 1, op: 'fresh', typeHrid: COMBAT, n: 4, targets: 'not a list' });
        handle({
            type: 'cost',
            id: 2,
            op: 'fresh',
            typeHrid: COMBAT,
            n: 4,
            targets: [{ hrid: H('armor'), minGrade: 3 }],
        });
        const answers = () => replies.filter((reply) => !reply.progress);
        await vi.waitFor(() => expect(answers()).toHaveLength(2));
        expect(answers()[0]).toEqual({ id: 1, error: expect.any(String) });
        const expected = await solver().freshCost(COMBAT, [{ hrid: H('armor'), minGrade: 3 }]);
        expect(answers()[1].id).toBe(2);
        expect(answers()[1].result.value / 300000).toBeCloseTo(expected.orbs, 12);
    });
});
