import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { otherRuns, workerShare } from './share-machine.mjs';

const run = { gates: false };
const gates = { gates: true };

describe('workerShare', () => {
    it.each([
        ['alone, half the threads up to four', 16, false, [], 4],
        ['alone on a big machine', 64, false, [], 4],
        ['alone on a small machine', 6, false, [], 3],
        ['beside one other run', 16, false, [run], 4],
        ['beside two', 16, false, [run, run], 2],
        ['beside five', 16, false, [run, run, run, run, run], 2],
        ['the full gates beside others', 16, true, [run, run, run], 4],
        ['the full gates on a small machine', 4, true, [], 2],
        ['beside the full gates', 16, false, [gates], 2],
        ['on one thread', 1, false, [run], 1],
        ['on two threads beside the gates', 2, false, [gates], 1],
    ])('%s: %i threads, gates %s', (_, threads, isGates, others, workers) => {
        expect(workerShare({ threads, gates: isGates, others })).toBe(workers);
    });
});

describe('otherRuns', () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-machine-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const put = (name) => fs.writeFileSync(path.join(dir, name), '');

    it('counts live runs, not itself, and clears away finished ones', () => {
        put(`${process.pid}.gates`);
        put(`${process.ppid}.run`);
        put('999999999.run');
        put('notes.txt');
        expect(otherRuns(dir, process.ppid, Date.now())).toEqual([{ pid: process.pid, gates: true }]);
        expect(fs.readdirSync(dir).sort()).toEqual([`${process.pid}.gates`, `${process.ppid}.run`, 'notes.txt'].sort());
    });

    it('drops one over two hours old: its process id may be another program by now', () => {
        put(`${process.pid}.run`);
        expect(otherRuns(dir, 1, Date.now() + 3 * 60 * 60 * 1000)).toEqual([]);
        expect(fs.readdirSync(dir)).toEqual([]);
    });
});
