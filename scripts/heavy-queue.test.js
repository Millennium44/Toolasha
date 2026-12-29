import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { endTree, heavyVitest, startTime, takeNumber, takeTurn } from './heavy-queue.mjs';

const FILE = resolve(import.meta.dirname, 'heavy-queue.mjs');
const ROOT = resolve(import.meta.dirname, '..');

let dir;
let children;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'heavy-queue-'));
    children = [];
});
afterEach(async () => {
    await Promise.all(children.map((child) => (child.kill('SIGKILL'), child.ended)));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// The line is about processes, so real ones wait in it here, in a folder of their own
const env = (over = {}) => ({
    ...process.env,
    CI: '',
    TOOLLENNIUM_HEAVY_TURN: '',
    TOOLLENNIUM_HEAVY_DIR: join(dir, 'line'),
    ...over,
});
function start(code) {
    const script = `import fs from 'node:fs';
import { takeTurn } from ${JSON.stringify(pathToFileURL(FILE).href)};
const line = { dir: ${JSON.stringify(join(dir, 'line'))}, poll: 5 };
const at = (name) => ${JSON.stringify(dir.replace(/\\/g, '/'))} + '/' + name;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
${code}`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: env() });
    child.out = '';
    child.stderr.on('data', (chunk) => (child.out += chunk));
    child.stdout.on('data', (chunk) => (child.out += chunk));
    child.ended = new Promise((done) => child.on('close', done));
    children.push(child);
    return child;
}
const shows = (child, text) => expect.poll(() => child.out, { timeout: 30_000, interval: 20 }).toContain(text);

describe('takeTurn', { timeout: 60_000 }, () => {
    it('never lets two of many racing jobs have the turn', async () => {
        const racers = Array.from({ length: 6 }, () =>
            start(`for (let i = 0; i < 20; i++) {
    const release = await takeTurn('race', { ...line, say: () => {} });
    fs.mkdirSync(at('busy')); // Throws while another job is in here
    await sleep(3);
    fs.rmdirSync(at('busy'));
    fs.appendFileSync(at('turns'), 'x');
    release();
}`)
        );
        for (const racer of racers) expect(await racer.ended, racer.out).toBe(0);
        expect(readFileSync(join(dir, 'turns'), 'utf8')).toHaveLength(120);
        // Old tickets are cleared away, up to the ones kept
        expect(existsSync(join(dir, 'line/ticket-000000001'))).toBe(false);
        expect(existsSync(join(dir, 'line/ticket-000000120'))).toBe(true);
    });

    it('serves in order, says who has the turn, and passes a killed holder and a killed waiter', async () => {
        const job = (name, then) =>
            start(
                `await takeTurn('${name}', { ...line, sayAgain: 50 }); fs.appendFileSync(at('order'), '${name} '); console.log('has it'); ${then}`
            );
        const holder = job('first', 'await sleep(60_000)');
        await shows(holder, 'has it');
        const second = job('second', '');
        await shows(second, 'waiting for first in ');
        expect(second.out).toContain(`(process ${holder.pid}, `);
        expect(second.out).toContain('; place 1 in line');
        // Again and again: a watchdog ends a run that prints nothing
        await expect.poll(() => second.out.split('waiting for first').length, { timeout: 30_000 }).toBeGreaterThan(3);
        const third = job('third', '');
        await shows(third, 'place 2 in line');
        const fourth = job('fourth', '');
        await shows(fourth, 'place 3 in line');
        third.kill('SIGKILL');
        await shows(fourth, 'place 2 in line');
        expect(readFileSync(join(dir, 'order'), 'utf8')).toBe('first ');
        holder.kill('SIGKILL');
        await Promise.all([second.ended, fourth.ended]);
        expect(readFileSync(join(dir, 'order'), 'utf8')).toBe('first second fourth ');
    });

    it('is not held up by a program that got the process id of a dead job', async () => {
        const other = start(`console.log('up'); await sleep(60_000)`);
        await shows(other, 'up');
        const since = Date.now() - 60 * 60_000;
        mkdirSync(join(dir, 'line'));
        writeFileSync(join(dir, 'line/ticket-000000001'), JSON.stringify({ pid: other.pid, what: 'dead', since }));
        const job = start(`await takeTurn('job', { ...line, checkAfter: 0 }); console.log('has it')`);
        expect(await job.ended, job.out).toBe(0);
        expect(job.out).toContain('dropped a job whose process is gone: dead');
    });

    it('takes a new number when its own was used and cleared away before it got there', () => {
        for (let i = 30; i < 50; i++) writeFileSync(join(dir, `ticket-0000000${i}`), '');
        expect(takeNumber(dir, { pid: process.pid, what: 'late' }, 5)).toBe(50);
        expect(JSON.parse(readFileSync(join(dir, 'ticket-000000050'), 'utf8')).what).toBe('late');
        expect(readFileSync(join(dir, 'ticket-000000005'), 'utf8')).toBe('');
    });

    it('passes a job that has the turn for an hour, not sooner', async () => {
        vi.useFakeTimers();
        try {
            const holder = { pid: process.ppid, what: 'hung', since: Date.now() };
            writeFileSync(join(dir, 'ticket-000000001'), JSON.stringify(holder));
            let turn = false;
            const lines = [];
            const options = { dir, poll: 60_000, checkAfter: Infinity, say: (line) => lines.push(line) };
            const waiting = takeTurn('next', options).then((release) => ((turn = true), release));
            await vi.advanceTimersByTimeAsync(59 * 60_000);
            expect(turn).toBe(false);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(turn).toBe(true);
            expect(lines.join()).toContain('held the turn for an hour: hung');
            (await waiting)();
        } finally {
            vi.useRealTimers();
        }
    });

    it('knows when a process started', async () => {
        const started = await startTime(process.pid);
        expect(Math.abs(started - performance.timeOrigin)).toBeLessThan(process.env.CI ? 60_000 : 5000);
    });
});

describe('the command', { timeout: 60_000 }, () => {
    const command = (args, over) => spawnSync(process.execPath, [FILE, ...args], { encoding: 'utf8', env: env(over) });
    const inner = [process.execPath, '-e', 'console.log("ran"); process.exit(7)'];

    it('runs a command as one turn, which what it starts shares, and ends as it does', () => {
        const r = command(['--label', 'outer', '--', process.execPath, FILE, '--', ...inner]);
        expect(r.stdout).toBe('ran\n');
        expect(r.status).toBe(7);
        expect(existsSync(join(dir, 'line/ticket-000000002'))).toBe(false);
        expect(readFileSync(join(dir, 'line/ticket-000000001'), 'utf8')).toBe('');
    });

    /** Start a command that starts another, end it, and look at whether the second one goes on. */
    async function ended(words, end) {
        const beats = join(dir, 'beats');
        const inside = `setInterval(() => require('fs').appendFileSync(${JSON.stringify(beats)}, 'x'), 10)`;
        const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(inside)}], { stdio: 'ignore' });
setInterval(() => {}, 1000)`;
        const job = spawn(process.execPath, [...words, '-e', script], { env: env(), stdio: 'ignore' });
        job.ended = new Promise((done) => job.on('close', done));
        children.push(job);
        await expect.poll(() => existsSync(beats), { timeout: 30_000 }).toBe(true);
        await end(job);
        const code = await job.ended;
        const count = readFileSync(beats, 'utf8').length;
        await new Promise((done) => setTimeout(done, 100));
        expect(readFileSync(beats, 'utf8')).toHaveLength(count);
        return code;
    }
    it('ends a process with all it started', () => ended([], (job) => endTree(job.pid)));
    // Windows has no signal a program could act on; the gates end the tree from outside there
    it.skipIf(process.platform === 'win32')('gives the turn back only when all it started has ended', async () => {
        expect(await ended([FILE, '--', process.execPath], (job) => job.kill('SIGTERM'))).toBe(143);
    });

    it('is not waited for by the pre-commit hook', () => {
        const stubs = 'node() { :; }; npx() { echo "$TOOLLENNIUM_HEAVY_TURN: $*"; }';
        const hook = spawnSync('bash', ['-c', `${stubs}; . .husky/pre-commit`], {
            encoding: 'utf8',
            cwd: ROOT,
            env: env(),
        });
        expect(hook.stdout).toBe('pre-commit: lint-staged\n');
    });

    it('goes on without a turn in CI, and when the line cannot be used', () => {
        expect(command(['--', ...inner], { CI: 'true' }).status).toBe(7);
        expect(existsSync(join(dir, 'line'))).toBe(false);
        writeFileSync(join(dir, 'line'), '');
        const r = command(['--', ...inner]);
        expect(r.status).toBe(7);
        expect(r.stderr).toContain('going on without a turn');
    });
});

describe('heavyVitest', () => {
    const TEST = 'scripts/claim.test.js';
    const FULL = 'the full test suite';
    it.each([
        ['a full run', ['run'], FULL],
        ['one part of it, by name', ['run', '--shard=1/4', '-t', 'word', '--maxWorkers', '1'], FULL],
        ['no command, outside a terminal', [], FULL],
        ['what changed since a branch', ['run', '--changed', 'main'], FULL],
        ['a word that names nothing', ['run', 'no-such-file-anywhere'], ''],
        ['related', ['related', '--run', TEST], 'tests related to a change'],
        ['a folder', ['run', 'scripts/'], 'the tests in scripts/'],
        ['one file', ['run', '--reporter', 'dot', TEST], ''],
        ['one file, Windows path and line', ['run', '.\\scripts\\claim.test.js:3'], ''],
        ['part of one name', ['run', 'scripts/claim'], ''],
        ['only the names', ['list', '--filesOnly'], ''],
        ['watching', ['--watch'], ''],
        ['watching, by command', ['dev'], ''],
    ])('%s', (_, words, what) => {
        expect(heavyVitest(words, ROOT, false)).toBe(what);
    });

    it('counts the files: over 20 is heavy, also by part of a name', () => {
        const files = Array.from({ length: 21 }, (_, i) => `part-${i}.test.js`);
        files.forEach((name) => writeFileSync(join(dir, name), ''));
        expect(heavyVitest(['run', ...files.slice(1)], dir, false)).toBe('');
        expect(heavyVitest(['run', ...files], dir, false)).toBe('21 test files');
        expect(heavyVitest(['run', 'part-'], dir, false)).toBe('21 test files');
        // Run from another folder, as an agent does
        expect(heavyVitest(['run', '--root', dir, files[0]], ROOT, false)).toBe('');
        expect(heavyVitest(['run', `--root=${dir}`, 'part-'], ROOT, false)).toBe('21 test files');
    });

    it('in a terminal, a bare or related run watches and takes no turn', () => {
        expect(heavyVitest([], ROOT, true)).toBe('');
        expect(heavyVitest(['related', TEST], ROOT, true)).toBe('');
        expect(heavyVitest(['run'], ROOT, true)).toBe(FULL);
        expect(heavyVitest(['related', '--run', TEST], ROOT, true)).not.toBe('');
    });
});
