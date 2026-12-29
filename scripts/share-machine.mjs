/**
 * How many workers a Vitest run takes, given the other runs on this machine.
 *
 * Every run used to take half the cores. Three agents' suites beside the full gates then asked for 32 workers on 16
 * threads, and tests failed on their time limits alone (2026-12-27: 15 of the 17 failures in the logs kept).
 *
 * Each run writes a file named after its process id in a folder shared by every checkout, this repo's and any other
 * that uses the same folder name. A file whose process is gone, or that is over two hours old, does not count.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RUNS_DIR = path.join(os.tmpdir(), 'toollennium-test-runs');
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const MIN_WORKERS = 2;
// A game runs on this machine: no run takes more, however many cores there are (maintainer, 2026-12-29)
const MAX_WORKERS = 4;

const isAlive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // Alive, but another user's
        return error.code === 'EPERM';
    }
};

/**
 * @param {Object} run
 * @param {number} run.threads - The machine's hardware threads
 * @param {boolean} run.gates - This is the full gates' run
 * @param {Array<{gates: boolean}>} run.others - The other runs going on now
 * @returns {number} Workers to take
 */
export function workerShare({ threads, gates, others }) {
    const half = Math.max(1, Math.floor(threads / 2));
    const least = Math.min(MIN_WORKERS, half);
    // The full gates hold up every landing behind them, so they do not split theirs
    if (gates) return Math.min(MAX_WORKERS, half);
    if (others.some((other) => other.gates)) return least;
    return Math.min(MAX_WORKERS, Math.max(least, Math.floor(half / (others.length + 1))));
}

/**
 * The other runs whose process is still there. Files of finished ones are removed.
 * @param {string} dir
 * @param {number} ownPid
 * @param {number} now - Epoch ms
 * @returns {Array<{pid: number, gates: boolean}>}
 */
export function otherRuns(dir, ownPid, now) {
    const runs = [];
    for (const name of fs.readdirSync(dir)) {
        const match = /^(\d+)\.(gates|run)$/.exec(name);
        if (!match || Number(match[1]) === ownPid) continue;
        const file = path.join(dir, name);
        try {
            if (now - fs.statSync(file).mtimeMs <= MAX_AGE_MS && isAlive(Number(match[1]))) {
                runs.push({ pid: Number(match[1]), gates: match[2] === 'gates' });
            } else {
                fs.rmSync(file, { force: true });
            }
        } catch {
            // Its own run removed it in between
        }
    }
    return runs;
}

/**
 * Count this run among the ones going on, and say how many workers it may take.
 * @returns {number|string} A value for Vitest's `maxWorkers`
 */
export function takeWorkerShare() {
    // A CI machine runs one suite and sets its own count
    if (process.env.CI) return '50%';
    try {
        const gates = process.env.TOOLLENNIUM_GATES === '1';
        fs.mkdirSync(RUNS_DIR, { recursive: true });
        const own = path.join(RUNS_DIR, `${process.pid}.${gates ? 'gates' : 'run'}`);
        fs.writeFileSync(own, '');
        process.once('exit', () => fs.rmSync(own, { force: true }));
        const others = otherRuns(RUNS_DIR, process.pid, Date.now());
        const workers = workerShare({ threads: os.availableParallelism(), gates, others });
        if (others.length > 0) {
            console.log(`[share-machine] ${others.length} other test run(s) going on: ${workers} workers`);
        }
        return workers;
    } catch {
        return workerShare({ threads: os.availableParallelism(), gates: true, others: [] });
    }
}
