/**
 * Node's Web Locks span worker threads, and the suite's files run on threads: a settings save here must not wait
 * for one another file has under way (see vitest.setup.js). The lock below is held by a thread of its own, as a
 * file running beside this one would hold it.
 */
import { test, expect, afterEach } from 'vitest';
import { Worker } from 'node:worker_threads';

let holder = null;
afterEach(() => holder?.terminate());

test('a settings-save lock held by another test file does not hold this one up', async () => {
    holder = new Worker(
        `const { parentPort } = require('node:worker_threads');
        navigator.locks.request('toolasha-settings-write', () => {
            parentPort.postMessage('held');
            return new Promise(() => setInterval(() => {}, 1000));
        });`,
        // Not this file's preloads: only the lock matters
        { eval: true, execArgv: [] }
    );
    await new Promise((resolve, reject) => {
        holder.once('message', resolve);
        holder.once('error', reject);
    });

    // Free for this file, by the browser's own "only if nobody holds it" question
    const lock = await navigator.locks.request('toolasha-settings-write', { ifAvailable: true }, (held) => held);
    expect(lock).toMatchObject({ name: 'toolasha-settings-write', mode: 'exclusive' });

    // Within one file the lock still works as a browser's does
    let release;
    const first = navigator.locks.request('toolasha-settings-write', () => new Promise((r) => (release = r)));
    expect(await navigator.locks.request('toolasha-settings-write', { ifAvailable: true }, (held) => held)).toBeNull();
    expect((await navigator.locks.query()).held.map((held) => held.name)).toEqual(['toolasha-settings-write']);
    release();
    await first;
});
