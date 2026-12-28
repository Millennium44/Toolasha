import { describe, test, expect, vi, afterEach } from 'vitest';
import { RunQueue, QUEUE_CAP, RETRY_MS } from './run-queue.js';

afterEach(() => vi.useRealTimers());

/** A queue whose host answers from `state`, recording what was run */
function harness() {
    const state = { blocked: null, stale: false, ran: [], outcome: () => ({ status: 'done', historyId: 1 }) };
    const queue = new RunQueue({
        blockedReason: () => state.blocked,
        runEntry: async (entry) => {
            state.ran.push(entry.number);
            return state.outcome(entry);
        },
        isStale: () => state.stale,
        onChange: () => {},
        onProgress: () => {},
    });
    for (const zone of ['a', 'a', 'b']) queue.add({ inputs: { zone } });
    return { queue, state, statuses: () => queue.entries.map((entry) => entry.status) };
}

describe('RunQueue', () => {
    test('runs identical entries each on its own, and lets go of their inputs', async () => {
        const { queue, state, statuses } = harness();
        await queue.runAll();
        expect(state.ran).toEqual([1, 2, 3]);
        expect(statuses()).toEqual(['done', 'done', 'done']);
        expect(queue.entries.map((entry) => entry.inputs)).toEqual([null, null, null]);
        expect(queue.active).toBe(false);
    });

    test('a thrown run is a failed entry and the rest still run', async () => {
        const { queue, state, statuses } = harness();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        state.outcome = (entry) => {
            if (entry.number === 2) throw new Error('boom');
            return { status: 'done', historyId: entry.number };
        };
        await queue.runAll();
        expect(statuses()).toEqual(['done', 'failed', 'done']);
        expect(queue.entries[1].error).toBe('boom');
    });

    test('refused: nothing is failed or dropped, and it asks again only on the retry interval', async () => {
        vi.useFakeTimers();
        const { queue, state, statuses } = harness();
        state.blocked = 'Busy.';
        await queue.runAll();
        await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
        expect(statuses()).toEqual(['waiting', 'waiting', 'waiting']);
        expect(queue.blocked).toBe('Busy.');
        expect(vi.getTimerCount()).toBe(1);
        state.blocked = null;
        await vi.advanceTimersByTimeAsync(RETRY_MS);
        expect(statuses()).toEqual(['done', 'done', 'done']);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a second Run all while refused adds no second timer', async () => {
        vi.useFakeTimers();
        const { queue, state } = harness();
        state.blocked = 'Busy.';
        await queue.runAll();
        await queue.runAll();
        expect(vi.getTimerCount()).toBe(1);
        queue.stop();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('only a cancel the queue did not ask for leaves a note', async () => {
        const { queue, state } = harness();
        state.outcome = () => ({ status: 'cancelled' });
        await queue.runAll();
        expect(queue.note).toContain('stopped run 1');
        state.outcome = () => {
            queue.stop();
            return { status: 'cancelled' };
        };
        await queue.runAll();
        expect(queue.note).toBe('');
    });

    test('a stale queue drops itself instead of running', async () => {
        const { queue, state } = harness();
        state.stale = true;
        await queue.runAll();
        expect(state.ran).toEqual([]);
        expect(queue.entries).toEqual([]);
    });

    test('a run that lands after reset changes nothing', async () => {
        const { queue, state } = harness();
        let land;
        state.outcome = () => new Promise((resolve) => (land = resolve));
        const running = queue.runAll();
        const [first] = queue.entries;
        queue.reset();
        land({ status: 'done', historyId: 9 });
        await running;
        expect(first.status).toBe('running');
        expect(queue.entries).toEqual([]);
        expect(state.ran).toEqual([1]);
    });

    test('holds no more than its cap', () => {
        const { queue } = harness();
        while (!queue.isFull) queue.add({});
        expect(queue.add({})).toBeNull();
        expect(queue.entries).toHaveLength(QUEUE_CAP);
    });
});
