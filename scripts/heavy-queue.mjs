#!/usr/bin/env node
/**
 * One heavy job at a time on this PC, first come, first served, over every checkout that has a copy of this file.
 *
 * Two full suites and two builds at once took the whole processor, and the game open on the same PC could no longer
 * save (2026-12-29). A heavy job is a full Vitest run, a `related` one, one over more than 20 files or a folder, and
 * every Rollup build. Small runs never wait.
 *
 *   await waitForTurn('vitest')                                in vitest.config.js, before anything else
 *   await waitForTurn('rollup')                                in a Rollup config
 *   node scripts/heavy-queue.mjs [--label <what>] -- <command>  several jobs as one turn
 *
 * The line is a folder of numbered tickets in the temp folder. The turn belongs to the lowest number still in use, so
 * there is no lock to break: numbers only go up, a number is taken by an atomic hard link, and a job that sees every
 * lower number finished can never see an unfinished one appear below it. A ticket is finished when its file is empty
 * (the job gave the turn back) or its process is gone. A job that still has the turn after an hour is passed.
 *
 * What a job starts takes part in its turn (TOOLLENNIUM_HEAVY_TURN) and never waits, or a job would wait for itself.
 * Never wait for anything else while holding a turn. CI and watch mode take no part. Whatever goes wrong in here, the
 * job goes on without a turn: a slow PC is better than a job that never starts.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TURN = 'TOOLLENNIUM_HEAVY_TURN';
const POLL_MS = 1000;
const SAY_AGAIN_MS = 60_000; // A waiting job must keep printing, or a watchdog takes it for dead
const CHECK_START_MS = 5 * 60_000; // Looking up when a process started takes most of a second
const FIRST_CHECK_MS = 10_000;
const MOST_HELD_MS = 60 * 60_000; // Behind the same job for an hour: it hangs
const START_SLACK_MS = 5000;
const KEPT = 20; // Finished tickets stay this long, so a number is never taken twice
const MANY_FILES = 20;

const queueDir = () => process.env.TOOLLENNIUM_HEAVY_DIR || path.join(os.tmpdir(), 'toollennium-heavy-queue');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// --- Tickets ---------------------------------------------------------------------------------------------------------

const ticketFile = (dir, number) => path.join(dir, `ticket-${String(number).padStart(9, '0')}`);

/** Every ticket's number, lowest first. */
function numbers(dir) {
    return fs
        .readdirSync(dir)
        .map((name) => Number(/^ticket-(\d+)$/.exec(name)?.[1]))
        .filter(Number.isInteger)
        .sort((a, b) => a - b);
}

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // Alive, but another user's
        return error.code === 'EPERM';
    }
}

/** What a ticket says, or null once it is finished. A file that cannot be read just now counts as in use. */
function inUse(dir, number) {
    let text;
    try {
        text = fs.readFileSync(ticketFile(dir, number), 'utf8');
    } catch (error) {
        return error.code === 'ENOENT' ? null : { pid: 0, what: 'a job that cannot be read' };
    }
    try {
        const ticket = JSON.parse(text);
        return isAlive(ticket.pid) ? ticket : null;
    } catch {
        // Empty: given back. A ticket is linked into place whole, so it is never half written
        return null;
    }
}

/** Remove a file nobody needs; one that cannot go now goes another time. */
function discard(file) {
    try {
        fs.rmSync(file, { force: true });
    } catch {
        // In use by a virus scanner
    }
}

/** Mark a ticket finished. */
function finish(dir, number) {
    for (let tries = 0; tries < 20; tries++) {
        try {
            fs.truncateSync(ticketFile(dir, number));
            return;
        } catch (error) {
            if (error.code === 'ENOENT') return;
            nap(10); // Windows refuses while a virus scanner has the file open
        }
    }
}

/**
 * Take the next number.
 * @param {string} dir
 * @param {Object} ticket - What the ticket says
 * @param {number} [next] - The number to try first, for a test of a number read long ago
 * @returns {number}
 */
export function takeNumber(dir, ticket, next = 0) {
    const own = path.join(dir, `new-${process.pid}-${Math.random().toString(36).slice(2)}`);
    try {
        for (let tries = 0; tries < 200; tries++) {
            let number;
            try {
                // A new file for each try: a ticket given up is emptied, and it is this same file under another name
                fs.rmSync(own, { force: true });
                fs.writeFileSync(own, JSON.stringify(ticket));
                number = next || (numbers(dir).at(-1) ?? 0) + 1;
                next = 0;
                fs.linkSync(own, ticketFile(dir, number));
            } catch (error) {
                if (tries === 199) throw error;
                nap(Math.random() * 10); // Another job took it first
                continue;
            }
            // A number is only free again after 20 higher ones were taken: this process was held up between reading
            // the numbers and linking its own, and a job with a higher number may have the turn
            if (numbers(dir).at(-1) < number + KEPT / 2) return number;
            finish(dir, number);
        }
        throw new Error('no number to be had');
    } finally {
        discard(own);
    }
}

/** Remove finished tickets, never one of the last 20. */
function tidy(dir) {
    const all = numbers(dir);
    for (const number of all) {
        if (number > all.at(-1) - KEPT) return;
        if (!inUse(dir, number)) discard(ticketFile(dir, number));
    }
}

/**
 * When a process started, in epoch ms, or null when that cannot be told.
 * @param {number} pid
 * @returns {Promise<number|null>}
 */
export async function startTime(pid) {
    if (process.platform === 'win32') {
        const command =
            `[DateTimeOffset]::new((Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CreationDate)` +
            '.ToUnixTimeMilliseconds()';
        const out = await new Promise((done) =>
            execFile(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', command],
                { windowsHide: true, timeout: 30_000 },
                (error, stdout) => done(error ? '' : stdout)
            )
        );
        return Number(out.trim()) || null;
    }
    try {
        const boot = Number(/^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))[1]);
        // The name in the second field may hold spaces, so count from the bracket that closes it
        const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ');
        return Number.isFinite(boot + Number(fields[19])) ? (boot + Number(fields[19]) / 100) * 1000 : null;
    } catch {
        return null;
    }
}

/** Whether the process of a ticket started after the ticket was written: the job died and its id was given away. */
async function isAnotherProcess(ticket) {
    const started = await startTime(ticket.pid);
    return started !== null && started > ticket.since + START_SLACK_MS;
}

// --- Waiting ---------------------------------------------------------------------------------------------------------

const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
const describe = (ticket) =>
    `${ticket.what}${ticket.where ? ` in ${ticket.where}` : ''}` +
    `${ticket.pid ? ` (process ${ticket.pid}, in line since ${clock(ticket.since)})` : ''}`;

/**
 * Wait in line and take the turn.
 * @param {string} what - The job, for those behind it
 * @param {Object} [options]
 * @param {string} [options.dir] - The folder of the line
 * @param {number} [options.poll] - Ms between looks
 * @param {number} [options.checkAfter] - Ms behind the same job before looking up whether it is still the same process
 * @param {number} [options.sayAgain] - Ms between two prints of the same line
 * @param {(line: string) => void} [options.say]
 * @returns {Promise<() => void>} Gives the turn back
 */
export async function takeTurn(
    what,
    {
        dir = queueDir(),
        poll = POLL_MS,
        checkAfter = FIRST_CHECK_MS,
        sayAgain = SAY_AGAIN_MS,
        say = (line) => console.error(line),
    } = {}
) {
    fs.mkdirSync(dir, { recursive: true });
    const ticket = { pid: process.pid, what, where: path.basename(process.cwd()), since: Date.now() };
    let number = takeNumber(dir, ticket);
    const release = () => finish(dir, number);
    process.once('exit', release);
    let said = '';
    let saidAt = 0;
    let front = 0;
    let heldMs = 0;
    let checkInMs = checkAfter;
    let failures = 0;
    try {
        tidy(dir);
        for (;;) {
            let ahead;
            try {
                const all = numbers(dir);
                if (!all.includes(number)) {
                    // Somebody emptied the temp folder
                    number = takeNumber(dir, ticket);
                    continue;
                }
                // A ticket with this process's id is one a dead process of the same id left
                ahead = all.filter(
                    (other) => other < number && (inUse(dir, other)?.pid ?? process.pid) !== process.pid
                );
                failures = 0;
            } catch (error) {
                if (++failures > 20) throw error;
                await sleep(poll);
                continue;
            }
            if (ahead.length === 0) break;
            const holder = inUse(dir, ahead[0]);
            if (!holder) continue;
            if (ahead[0] !== front) {
                front = ahead[0];
                heldMs = 0;
                checkInMs = checkAfter;
            }
            if (holder.pid && checkInMs <= 0) {
                checkInMs = CHECK_START_MS;
                if (await isAnotherProcess(holder)) {
                    say(`[heavy-queue] dropped a job whose process is gone: ${describe(holder)}`);
                    finish(dir, front);
                    continue;
                }
            }
            if (heldMs >= MOST_HELD_MS) {
                say(`[heavy-queue] passing a job that has held the turn for an hour: ${describe(holder)}`);
                finish(dir, front);
                continue;
            }
            const line = `[heavy-queue] waiting for ${describe(holder)}; place ${ahead.length} in line`;
            if (line !== said || Date.now() - saidAt >= sayAgain) {
                say(line);
                said = line;
                saidAt = Date.now();
            }
            await sleep(poll);
            // Counted in looks, not by the clock: a PC that slept for hours did not leave the holder time to work
            heldMs += poll;
            checkInMs -= poll;
        }
        if (said) say('[heavy-queue] this job has the turn now');
        return release;
    } catch (error) {
        release();
        throw error;
    }
}

// --- Which jobs are heavy --------------------------------------------------------------------------------------------

const TAKES_A_VALUE = new Set(
    (
        '-t --testNamePattern -c --config -r --root --dir --shard --maxWorkers --pool --reporter --outputFile --exclude ' +
        '--project --environment --testTimeout --hookTimeout --teardownTimeout --retry --bail --mode ' +
        '--changed --maxConcurrency --minWorkers --slowTestThreshold --vmMemoryLimit --execArgv --sequence.seed'
    ).split(' ')
);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const NOT_SEARCHED = new Set(['node_modules', 'dist', '.git', '.claude']);

/** Every test file below a folder, as paths from it with `/`. */
function testFiles(root, below = '') {
    return fs.readdirSync(path.join(root, below), { withFileTypes: true }).flatMap((entry) => {
        const name = below ? `${below}/${entry.name}` : entry.name;
        if (entry.isDirectory()) return NOT_SEARCHED.has(entry.name) ? [] : testFiles(root, name);
        return TEST_FILE.test(entry.name) ? [name] : [];
    });
}

/**
 * What to call a Vitest run in the line, or '' when it needs no turn.
 * A file that does not exist is no reason to wait: Vitest finds nothing and ends.
 * @param {string[]} words - The words after `vitest`
 * @param {string} cwd
 * @param {boolean} canWatch - Vitest watches when run without `run` in a terminal
 * @returns {string}
 */
export function heavyVitest(words, cwd, canWatch) {
    const plain = words.filter((word, i) => !word.startsWith('-') && !TAKES_A_VALUE.has(words[i - 1]));
    const command = ['run', 'related', 'watch', 'dev', 'bench', 'list'].includes(plain[0]) ? plain.shift() : '';
    const has = (...flags) => words.some((word) => flags.includes(word));
    if (['watch', 'dev'].includes(command) || has('--watch', '-w', '--ui', '--standalone')) return '';
    if (canWatch && !['run', 'bench', 'list'].includes(command) && !has('--run', '--watch=false', '--no-watch'))
        return '';
    if (command === 'list' && has('--filesOnly')) return '';
    if (command === 'related') return 'tests related to a change';
    const filters = plain.map((word) => word.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+$/, ''));
    if (filters.length === 0) return 'the full test suite';
    const flag = words.findIndex((word) => /^(?:-r|--root)(?:=|$)/.test(word));
    const named = flag < 0 ? '' : words[flag].includes('=') ? words[flag].replace(/^[^=]*=/, '') : words[flag + 1];
    const root = path.resolve(cwd, named || '');
    const files = new Set();
    let all;
    for (const filter of filters) {
        const stat = fs.statSync(path.resolve(root, filter), { throwIfNoEntry: false });
        if (stat?.isDirectory()) return `the tests in ${filter}`;
        if (stat) files.add(filter);
        else {
            // Part of a path, as Vitest matches it
            all ??= testFiles(root);
            all.filter((file) => file.includes(filter)).forEach((file) => files.add(file));
        }
    }
    return files.size > MANY_FILES ? `${files.size} test files` : '';
}

/** What to call this process in the line, or '' when it is no heavy job: a config is also imported by other programs. */
function ownJob(kind) {
    const program = path.basename(process.argv[1] || '');
    const words = process.argv.slice(2);
    if (!program.startsWith(kind)) return '';
    if (kind === 'vitest') return heavyVitest(words, process.cwd(), Boolean(process.stdin.isTTY));
    return words.some((word) => ['-w', '--watch'].includes(word)) ? '' : 'a build';
}

/**
 * For a tool's config: wait here until this process may run, when it is a heavy job.
 * @param {'vitest'|'rollup'} kind - The tool whose config this is
 */
export async function waitForTurn(kind) {
    if (process.env.CI || process.env[TURN]) return;
    try {
        const what = ownJob(kind);
        if (!what) return;
        await takeTurn(what);
        process.env[TURN] = String(process.pid);
    } catch (error) {
        console.error(`[heavy-queue] going on without a turn: ${error.message}`);
    }
}

/**
 * End a process and all it started, and wait until they are gone. A signal to a script alone leaves its jobs running.
 * @param {number} pid
 */
export async function endTree(pid) {
    const all = [pid];
    if (process.platform === 'win32') {
        try {
            execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
        } catch {
            // Gone already
        }
    } else {
        const signal = (one, name) => {
            try {
                process.kill(one, name);
            } catch {
                // Gone already
            }
        };
        // Each is stopped before its children are listed, so it cannot start another one meanwhile
        for (let i = 0; i < all.length; i++) {
            signal(all[i], 'SIGSTOP');
            const table = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n');
            const rows = table.map((row) => row.trim().split(/\s+/).map(Number));
            all.push(...rows.filter(([, parent]) => parent === all[i]).map(([child]) => child));
        }
        all.forEach((one) => signal(one, 'SIGKILL'));
    }
    for (let i = 0; i < 100 && all.some(isAlive); i++) await sleep(50);
}

/** Run a command as one heavy job and end as it does. */
async function runCommand(argv) {
    const dashes = argv.indexOf('--');
    const [command, ...args] = dashes < 0 ? [] : argv.slice(dashes + 1);
    if (!command) {
        console.error('usage: node heavy-queue.mjs [--label <what>] -- <command> [args...]');
        return 2;
    }
    const label = argv[0] === '--label' ? argv[1] : command;
    const env = { ...process.env };
    if (!env.CI && !env[TURN]) {
        try {
            await takeTurn(label);
            env[TURN] = String(process.pid);
        } catch (error) {
            console.error(`[heavy-queue] going on without a turn: ${error.message}`);
        }
    }
    return new Promise((done) => {
        const child = spawn(command, args, { stdio: 'inherit', env });
        // The turn lasts as long as anything the command started. Ctrl+C too: a script's background jobs ignore it
        let ending = false;
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
            process.on(signal, async () => {
                if (ending) return;
                ending = true;
                try {
                    await endTree(child.pid);
                } catch (error) {
                    console.error(`[heavy-queue] ${error.message}`);
                    child.kill('SIGKILL');
                }
                done(128 + os.constants.signals[signal]);
            });
        }
        child.on('error', (error) => {
            console.error(`[heavy-queue] ${command}: ${error.message}`);
            done(127);
        });
        child.on('exit', (code, signal) => {
            if (!ending) done(code ?? 128 + (os.constants.signals[signal] || 0));
        });
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = await runCommand(process.argv.slice(2));
}
