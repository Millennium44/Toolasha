import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { otherRuns, workerShare } from './share-machine.mjs';

const run = { gates: false };
const gates = { gates: true };

describe('workerShare', () => {
    it('takes half the threads alone, and splits them with other runs', () => {
        expect(workerShare({ threads: 16, gates: false, others: [] })).toBe(8);
        expect(workerShare({ threads: 16, gates: false, others: [run] })).toBe(4);
        expect(workerShare({ threads: 16, gates: false, others: [run, run, run, run, run] })).toBe(2);
    });

    it('leaves the full gates their half, and stays small beside them', () => {
        expect(workerShare({ threads: 16, gates: true, others: [run, run, run] })).toBe(8);
        expect(workerShare({ threads: 16, gates: false, others: [gates] })).toBe(2);
    });

    it('never asks for no workers on a small machine', () => {
        expect(workerShare({ threads: 1, gates: false, others: [run] })).toBe(1);
        expect(workerShare({ threads: 2, gates: false, others: [gates] })).toBe(1);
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
