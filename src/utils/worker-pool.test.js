/**
 * Worker pool: the failure modes a pool has that a plain promise does not.
 *
 * A worker that dies without firing `error` is the interesting one — nothing
 * settles the task, nothing frees the slot, and the calculator awaiting a
 * result waits for the rest of the session. That is what the timeout is for,
 * and it needs a fake Worker to reproduce.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import WorkerPool, { createIdlePoolReaper } from './worker-pool.js';

/** Workers created by the fake constructor, newest last. */
let created = [];
/** Object URLs handed out and revoked, so the leak fix is observable. */
let urls = [];

/**
 * A Worker that does nothing at all unless a test tells it to answer.
 */
class SilentWorker {
    constructor(url) {
        this.url = url;
        this.terminated = false;
        this.posted = [];
        this._listeners = new Map();
        created.push(this);
    }

    addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set());
        this._listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
        this._listeners.get(type)?.delete(fn);
    }

    postMessage(message) {
        this.posted.push(message);
    }

    terminate() {
        this.terminated = true;
    }

    /**
     * Deliver a message as the real worker would.
     * @param {Object} data - The message payload
     */
    reply(data) {
        for (const fn of this._listeners.get('message') || []) fn({ data });
    }

    /** Report an error as the real worker would: the property handler, then the listeners. */
    fail() {
        const event = { message: 'worker failed' };
        this.onerror?.(event);
        for (const fn of [...(this._listeners.get('error') || [])]) fn(event);
    }

    /** How many listeners of a type are still attached. */
    listenerCount(type) {
        return this._listeners.get(type)?.size ?? 0;
    }
}

beforeEach(() => {
    created = [];
    urls = [];
    vi.stubGlobal('Worker', SilentWorker);
    vi.stubGlobal('URL', {
        createObjectURL: vi.fn(() => {
            const url = `blob:fake/${urls.length}`;
            urls.push({ url, revoked: false });
            return url;
        }),
        revokeObjectURL: vi.fn((url) => {
            const entry = urls.find((u) => u.url === url);
            if (entry) entry.revoked = true;
        }),
    });
    vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('WorkerPool task timeouts', () => {
    test('a worker that never answers rejects its task instead of hanging forever', async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 1000 });
        await pool.initialize();
        const promise = pool.execute({ work: 1 });
        const assertion = expect(promise).rejects.toThrow(/timed out after 1000ms/);

        await vi.advanceTimersByTimeAsync(1001);
        await assertion;
    });

    test('the timed-out worker is replaced and the slot freed for the next task', async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 1000 });
        await pool.initialize();

        const first = pool.execute({ work: 1 });
        const firstRejects = expect(first).rejects.toThrow(/timed out/);
        await vi.advanceTimersByTimeAsync(1001);
        await firstRejects;

        expect(created[0].terminated).toBe(true);
        expect(pool.getStats().busyWorkers).toBe(0);

        // A second task goes to the replacement worker and completes normally
        const second = pool.execute({ work: 2 });
        await vi.advanceTimersByTimeAsync(0);
        const replacement = created[created.length - 1];
        replacement.reply({ taskId: replacement.posted[0].taskId, result: 'ok' });
        await expect(second).resolves.toBe('ok');
    });

    test('a queued task is started once the timed-out slot frees up', async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 1000 });
        // Initialized up front so the two executes queue in call order: the
        // first execute on an uninitialized pool awaits initialize(), which
        // lets a second call overtake it and take the only worker.
        await pool.initialize();

        const first = pool.execute({ work: 1 });
        const queued = pool.execute({ work: 2 });
        // Captured rather than asserted with `.rejects`, which does not settle
        // cleanly once the fake clock has been advanced more than once
        const firstError = first.catch((error) => error);

        expect(pool.taskQueue).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1001);
        expect((await firstError).message).toMatch(/timed out/);

        const replacement = created[created.length - 1];
        expect(replacement.posted).toHaveLength(1);
        replacement.reply({ taskId: replacement.posted[0].taskId, result: 'queued-ran' });
        await expect(queued).resolves.toBe('queued-ran');
    });

    test('a normal answer cancels the deadline and detaches its listeners', async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 1000 });
        await pool.initialize();

        const promise = pool.execute({ work: 1 });
        await vi.advanceTimersByTimeAsync(0);
        const worker = created[0];
        worker.reply({ taskId: worker.posted[0].taskId, result: 42 });

        await expect(promise).resolves.toBe(42);
        expect(worker.listenerCount('message')).toBe(0);
        expect(worker.listenerCount('error')).toBe(0);

        // The deadline must not fire after the task already settled
        await vi.advanceTimersByTimeAsync(5000);
        expect(worker.terminated).toBe(false);
    });

    test('a timeout of 0 disables the deadline entirely', async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 0 });
        await pool.initialize();
        const promise = pool.execute({ work: 1 });

        await vi.advanceTimersByTimeAsync(600000);
        expect(created[0].terminated).toBe(false);

        const worker = created[0];
        worker.reply({ taskId: worker.posted[0].taskId, result: 'late but fine' });
        await expect(promise).resolves.toBe('late but fine');
    });
});

describe('WorkerPool after a worker reports an error', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    test('the queued task goes to a fresh worker, not the one that failed', async () => {
        const pool = new WorkerPool({}, 1);
        await pool.initialize();
        const first = pool.execute({ work: 1 }).catch((error) => error);
        const queued = pool.execute({ work: 2 });

        created[0].fail();
        expect((await first).message).toBe('worker failed');

        expect(created).toHaveLength(2);
        expect(created[0].terminated).toBe(true);
        expect(created[0].posted).toHaveLength(1);
        created[1].reply({ taskId: created[1].posted[0].taskId, result: 'ran' });
        await expect(queued).resolves.toBe('ran');
    });

    test('a worker that failed while idle is rebuilt before it is given a task', async () => {
        const pool = new WorkerPool({}, 1);
        await pool.initialize();
        created[0].fail();

        const task = pool.execute({ work: 1 });
        expect(created[0].posted).toHaveLength(0);
        created[1].reply({ taskId: created[1].posted[0].taskId, result: 'ran' });
        await expect(task).resolves.toBe('ran');
    });

    test('every queued task settles when no worker can be rebuilt', async () => {
        const pool = new WorkerPool({}, 1);
        await pool.initialize();
        const tasks = [1, 2, 3].map((work) => pool.execute({ work }).catch((error) => error.message));
        vi.stubGlobal(
            'Worker',
            class {
                constructor() {
                    throw new Error('blocked');
                }
            }
        );

        created[0].fail();

        const none = 'Worker pool has no workers available';
        await expect(Promise.all(tasks)).resolves.toEqual(['worker failed', none, none]);
    });
});

describe('WorkerPool.terminate', () => {
    test('rejects the in-flight and the queued tasks instead of leaving them awaited forever', async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 1000 });
        await pool.initialize();

        const inFlight = pool.execute({ work: 1 });
        const queued = pool.execute({ work: 2 });
        const inFlightError = inFlight.catch((error) => error);
        const queuedError = queued.catch((error) => error);

        pool.terminate();

        expect((await inFlightError).message).toMatch(/pool terminated/i);
        expect((await queuedError).message).toMatch(/pool terminated/i);

        // The in-flight task's deadline went with it; nothing is left to fire
        await vi.advanceTimersByTimeAsync(5000);
        expect(created[0].listenerCount('message')).toBe(0);
    });

    test('a task that already answered is not rejected a second time', async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 1000 });
        await pool.initialize();

        const promise = pool.execute({ work: 1 });
        await vi.advanceTimersByTimeAsync(0);
        const worker = created[0];
        worker.reply({ taskId: worker.posted[0].taskId, result: 7 });
        await expect(promise).resolves.toBe(7);

        expect(() => pool.terminate()).not.toThrow();
    });
});

describe('WorkerPool with no workers left', () => {
    test('execute refuses rather than queueing a task nothing can pick up', async () => {
        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 0 });
        await pool.initialize();

        // What replaceWorker's failure path leaves behind: an initialized pool with
        // an empty worker list, where a queued task would wait for the whole session
        pool.workers.length = 0;

        await expect(pool.execute({ work: 1 })).rejects.toThrow(/no workers/i);
        expect(pool.taskQueue).toHaveLength(0);
    });

    test('losing the last worker rejects the queue and lets the next execute rebuild the pool', async () => {
        vi.useFakeTimers();

        // The replacement Worker construction fails — a browser out of threads, or a
        // blob URL the page can no longer instantiate — which is what makes
        // replaceWorker drop the slot instead of rebuilding it.
        let failConstruction = false;
        vi.stubGlobal(
            'Worker',
            class extends SilentWorker {
                constructor(url) {
                    if (failConstruction) throw new Error('cannot construct worker');
                    super(url);
                }
            }
        );

        const pool = new WorkerPool({}, 1, { taskTimeoutMs: 1000 });
        await pool.initialize();

        const inFlight = pool.execute({ work: 1 });
        const queued = pool.execute({ work: 2 });
        const inFlightError = inFlight.catch((error) => error);
        const queuedError = queued.catch((error) => error);
        expect(pool.taskQueue).toHaveLength(1);

        failConstruction = true;
        await vi.advanceTimersByTimeAsync(1001);

        // The in-flight task fails on its deadline as before; the queued one used to
        // sit in taskQueue with no deadline armed and no worker left to pick it up,
        // awaited by its caller for the rest of the session.
        expect((await inFlightError).message).toMatch(/timed out/);
        expect((await queuedError).message).toMatch(/no workers/i);
        expect(pool.workers).toHaveLength(0);
        expect(pool.taskQueue).toHaveLength(0);
        // ...and `initialized` stayed true, so initialize() early-returned forever
        expect(pool.initialized).toBe(false);

        failConstruction = false;
        const afterRebuild = pool.execute({ work: 3 });
        await vi.advanceTimersByTimeAsync(0);
        expect(pool.workers).toHaveLength(1);
        const rebuilt = created[created.length - 1];
        rebuilt.reply({ taskId: rebuilt.posted[0].taskId, result: 'ok' });
        await expect(afterRebuild).resolves.toBe('ok');
    });
});

describe('WorkerPool object URLs', () => {
    test('every object URL is revoked as soon as its worker holds it', async () => {
        const pool = new WorkerPool({}, 3, { taskTimeoutMs: 0 });
        await pool.initialize();

        expect(urls).toHaveLength(3);
        expect(urls.every((entry) => entry.revoked)).toBe(true);
    });
});

describe('createIdlePoolReaper', () => {
    test('terminates after the idle window and not before', () => {
        vi.useFakeTimers();
        const terminate = vi.fn();
        const reaper = createIdlePoolReaper(terminate, 1000);

        reaper.touch();
        vi.advanceTimersByTime(999);
        expect(terminate).not.toHaveBeenCalled();

        vi.advanceTimersByTime(2);
        expect(terminate).toHaveBeenCalledTimes(1);
    });

    test('each use restarts the countdown', () => {
        vi.useFakeTimers();
        const terminate = vi.fn();
        const reaper = createIdlePoolReaper(terminate, 1000);

        reaper.touch();
        vi.advanceTimersByTime(800);
        reaper.touch();
        vi.advanceTimersByTime(800);
        expect(terminate).not.toHaveBeenCalled();

        vi.advanceTimersByTime(300);
        expect(terminate).toHaveBeenCalledTimes(1);
    });

    test('a busy pool is not torn down mid-batch', () => {
        vi.useFakeTimers();
        const terminate = vi.fn();
        let busy = true;
        const reaper = createIdlePoolReaper(terminate, 1000, () => busy);

        reaper.touch();
        vi.advanceTimersByTime(1001);
        expect(terminate).not.toHaveBeenCalled();

        busy = false;
        vi.advanceTimersByTime(1001);
        expect(terminate).toHaveBeenCalledTimes(1);
    });

    test('cancel stops a pending teardown', () => {
        vi.useFakeTimers();
        const terminate = vi.fn();
        const reaper = createIdlePoolReaper(terminate, 1000);

        reaper.touch();
        reaper.cancel();
        vi.advanceTimersByTime(5000);
        expect(terminate).not.toHaveBeenCalled();
    });
});

describe('WorkerPool partial initialization', () => {
    /** Make the Nth worker construction (1-based, counted from now) throw. */
    function failOnConstruction(n) {
        let count = 0;
        vi.stubGlobal(
            'Worker',
            class extends SilentWorker {
                constructor(url) {
                    count += 1;
                    if (count === n) throw new Error('worker refused');
                    super(url);
                }
            }
        );
    }

    test('a failure part-way terminates the workers already built and leaves an empty pool', async () => {
        failOnConstruction(3);
        const pool = new WorkerPool({}, 4, { taskTimeoutMs: 0 });
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(pool.initialize()).rejects.toThrow('worker refused');

        expect(created).toHaveLength(2);
        expect(created.every((w) => w.terminated)).toBe(true);
        expect(pool.workers).toHaveLength(0);
        expect(pool.initialized).toBe(false);
        expect(urls.every((entry) => entry.revoked)).toBe(true);
    });

    test('a retry through execute() builds exactly poolSize workers, however often it failed before', async () => {
        const pool = new WorkerPool({}, 4, { taskTimeoutMs: 0 });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        for (const n of [2, 3]) {
            failOnConstruction(n);
            await expect(pool.execute({ a: 1 })).rejects.toThrow('worker refused');
        }
        created = [];
        vi.stubGlobal('Worker', SilentWorker);

        const pending = pool.execute({ a: 1 });
        await Promise.resolve();
        await Promise.resolve();

        expect(created).toHaveLength(4);
        expect(pool.workers).toHaveLength(4);
        pool.terminate();
        await expect(pending).rejects.toThrow();
    });

    test('executeAll retries a failed initialization with a pool of exactly poolSize', async () => {
        failOnConstruction(2);
        const pool = new WorkerPool({}, 3, { taskTimeoutMs: 0 });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(pool.executeAll([{ a: 1 }])).rejects.toThrow('worker refused');
        created = [];
        vi.stubGlobal('Worker', SilentWorker);

        const pending = pool.executeAll([{ a: 1 }]);
        await Promise.resolve();
        await Promise.resolve();

        expect(pool.workers).toHaveLength(3);
        expect(created).toHaveLength(3);
        pool.terminate();
        await expect(pending).rejects.toThrow();
    });
});
