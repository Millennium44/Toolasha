#!/usr/bin/env node
// Reserve something several chats share: a test character, or the dev build in dist/. Four chats took turns on one
// character and one build by message on 2026-12-28, about a dozen messages in an hour, and one build was overwritten.
//
//   node scripts/claim.mjs take <thing> "<what for>" [--minutes 30] [--as "<chat title>"]
//   node scripts/claim.mjs check <thing>          (exits 1 when another chat holds it, takes nothing)
//   node scripts/claim.mjs free <thing>
//   node scripts/claim.mjs list
//
// <thing> is `dist`, `dist-companion` (a companion script's test build) or a character id (`32030`). take exits 1 and names the holder while another chat holds it; taking
// your own again renews it. A claim ends at its time by itself, so a chat that stops never blocks one for good.
// dev-load-branch.sh takes `dist` on its own. Claims live in <git common dir>/claims, shared by every worktree.
// A claim is a note between chats, not a lock on the game: nothing stops a tab that never asked.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MINUTES = 30;
const MAX_MINUTES = 12 * 60;
const LOCK_STALE_MS = 10_000;

const thingName = (thing) => {
    if (!/^[A-Za-z0-9_-]+$/.test(thing || '')) throw new Error(`not a thing to claim: ${thing || '(nothing given)'}`);
    return thing.toLowerCase();
};

/**
 * Read one claim.
 * @param {string} dir - The claims folder
 * @param {string} thing - `dist` or a character id
 * @param {number} now - Epoch ms
 * @returns {Object|null} The claim, or null when there is none, it has ended or it cannot be read
 */
export function readClaim(dir, thing, now = Date.now()) {
    try {
        const claim = JSON.parse(readFileSync(join(dir, `${thingName(thing)}.json`), 'utf8'));
        return Number(claim.until) > now ? claim : null;
    } catch {
        return null;
    }
}

/** Run `change` while no other process changes a claim in this folder. */
function locked(dir, change) {
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, '.lock');
    const giveUp = Date.now() + 2 * LOCK_STALE_MS;
    for (;;) {
        try {
            mkdirSync(lock);
            break;
        } catch (error) {
            // Windows answers EPERM for a folder another process is just removing
            if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
            if (Date.now() > giveUp) throw new Error(`cannot get ${lock}`, { cause: error });
            try {
                if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
            } catch {
                // Gone already: try again
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
    }
    try {
        return change();
    } finally {
        rmSync(lock, { recursive: true, force: true });
    }
}

/**
 * Take or renew a claim.
 * @param {string} dir - The claims folder
 * @param {Object} request - `{ thing, chat, what, minutes, as, force }`; `force` takes it from its holder
 * @param {number} now - Epoch ms
 * @returns {{ok: boolean, claim: Object, before: Object|null}} `claim` is the holder's when refused; `before` is the
 *   claim this one replaced, if one was running
 */
export function takeClaim(
    dir,
    { thing, chat, what, minutes = DEFAULT_MINUTES, as = '', force = false },
    now = Date.now()
) {
    const name = thingName(thing);
    if (!chat) throw new Error('no chat id: set CLAUDE_CODE_SESSION_ID');
    if (!String(what || '').trim()) throw new Error('say what it is for');
    if (!(minutes > 0 && minutes <= MAX_MINUTES)) throw new Error(`minutes must be 1 to ${MAX_MINUTES}`);
    return locked(dir, () => {
        const before = readClaim(dir, name, now);
        if (before && before.chat !== chat && !force) return { ok: false, claim: before, before };
        const mine = before?.chat === chat ? before : null;
        const claim = {
            thing: name,
            chat,
            as: as || mine?.as || '',
            what,
            since: mine?.since ?? now,
            // Renewing never shortens what the chat already reserved
            until: Math.max(now + minutes * 60_000, mine?.until ?? 0),
        };
        const file = join(dir, `${name}.json`);
        writeFileSync(`${file}.new`, JSON.stringify(claim, null, 2));
        renameSync(`${file}.new`, file);
        return { ok: true, claim, before };
    });
}

/**
 * Give a claim back. Another chat's running claim is left alone.
 * @param {string} dir - The claims folder
 * @param {string} thing - `dist` or a character id
 * @param {string} chat - The chat giving it back
 * @param {number} now - Epoch ms
 * @returns {{ok: boolean, claim: Object|null}} `claim` is the holder's when refused, else what was given back
 */
export function freeClaim(dir, thing, chat, now = Date.now()) {
    const name = thingName(thing);
    return locked(dir, () => {
        const claim = readClaim(dir, name, now);
        if (claim && claim.chat !== chat) return { ok: false, claim };
        rmSync(join(dir, `${name}.json`), { force: true });
        return { ok: true, claim };
    });
}

/** Every running claim, by name. */
export function listClaims(dir, now = Date.now()) {
    let files = [];
    try {
        files = readdirSync(dir).filter((file) => file.endsWith('.json'));
    } catch {
        // Nothing was ever claimed
    }
    return files
        .sort()
        .map((file) => readClaim(dir, file.slice(0, -'.json'.length), now))
        .filter(Boolean);
}

/** "32030: Nine big projects, melee recording, until 21:30 (25 min left)", in local time. */
export function describeClaim(claim, now = Date.now()) {
    const time = new Date(claim.until);
    const clock = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
    const who = claim.as || `chat ${claim.chat.slice(0, 8)}`;
    return `${claim.thing}: ${who}, ${claim.what}, until ${clock} (${Math.ceil((claim.until - now) / 60_000)} min left)`;
}

function parse(argv) {
    const options = { words: [], minutes: DEFAULT_MINUTES, as: '', force: false };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--minutes') options.minutes = Number(argv[++i]);
        else if (argv[i] === '--as') options.as = argv[++i] || '';
        else if (argv[i] === '--force') options.force = true;
        else if (argv[i].startsWith('--')) throw new Error(`unknown option ${argv[i]}`);
        else options.words.push(argv[i]);
    }
    return options;
}

function main() {
    const { words, minutes, as, force } = parse(process.argv.slice(2));
    const [command, thing, what] = words;
    const chat = process.env.CLAUDE_CODE_SESSION_ID || '';
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
    const dir = join(resolve(common), 'claims');
    if (command === 'list') {
        const claims = listClaims(dir);
        for (const claim of claims) console.log(describeClaim(claim) + (claim.chat === chat ? ' (this chat)' : ''));
        if (!claims.length) console.log('Nothing is claimed.');
        return 0;
    }
    if (command === 'check') {
        const claim = readClaim(dir, thing);
        if (!claim || claim.chat === chat) return 0;
        console.log(`[claim] taken already: ${describeClaim(claim)}`);
        return 1;
    }
    if (command === 'take') {
        const { ok, claim, before } = takeClaim(dir, { thing, chat, what, minutes, as, force });
        if (ok && before && before.chat !== chat) console.log(`[claim] taken from ${describeClaim(before)}`);
        console.log(`[claim] ${ok ? 'yours: ' : 'taken already: '}${describeClaim(claim)}`);
        return ok ? 0 : 1;
    }
    if (command === 'free') {
        const { ok, claim } = freeClaim(dir, thing, chat);
        if (ok) console.log(`[claim] ${thing} is free`);
        else console.log(`[claim] not yours to free: ${describeClaim(claim)}`);
        return ok ? 0 : 1;
    }
    console.error(
        'usage: claim.mjs take <thing> "<what for>" [--minutes N] [--as "<chat>"] | check <thing> | free <thing> | list'
    );
    return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(`[claim] ${error.message}`);
        process.exitCode = 2;
    }
}
