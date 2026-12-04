/**
 * Audit of the websocket duplicate filter.
 *
 * websocket.js drops a byte-identical message that reaches processMessage again on the same socket
 * within CONTENT_DEDUP_WINDOW_MS (one second), unless its type is in SKIP_DEDUP_TYPES. The key covers
 * the whole message (length, edges, a hash of every character), so a shared 100-character prefix
 * never collapses two messages, and a whole-state message that returns to an earlier state later
 * (block, unblock, block) is handled. What the window still drops is a repeat inside one second, so
 * a type belongs in SKIP_DEDUP_TYPES only when the server can legitimately send the same bytes twice
 * that fast and a second delivery matters (ticks, signals that count).
 *
 * Every type some module subscribes to must be classified here: in SKIP_DEDUP_TYPES or in DEDUP_OK
 * (with the reason a same-second repeat cannot matter). A new subscription fails until it is
 * classified.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Types whose byte-identical repeat inside the one-second window cannot lose anything. One reason each. */
const DEDUP_OK = {
    chat_message_received: 'every line carries its own id and timestamp, so two lines are never byte-identical',
    cancel_character_action: 'a signal; the only handler resets a session, which is idempotent',
    init_character_data: 'one per login, and the dedup key is per socket, so a new connection is never a repeat',
    skills_updated: 'delta rows carrying experience; the same bytes twice in a second is one frame or a no-op merge',
    guild_characters_updated: 'whole guildCharacterMap replacement; identical bytes are the same state',
    guild_trial_signup_updated: 'per-character state; identical bytes within a second are the same sign-up state',
    collections_updated: 'delta of whole rows; identical bytes would set the same counts again',
    monsters_updated: 'whole bestiary list; identical bytes are the same state',
    loot_log_updated: 'whole log list; identical bytes are the same list',
    init_client_data: 'whole static game data; identical bytes are the same version, which the handler ignores',
};

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === '__fixtures__' || entry.name === 'node_modules') continue;
            walk(full, out);
        } else if (entry.name.endsWith('.js') && !/\.test\.js$/.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

function subscribedTypes() {
    const types = new Set();
    const re = /webSocketHook\s*\.on\(\s*(['"])([a-z_]+)\1/g;
    for (const file of walk(SRC)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const match of text.matchAll(re)) types.add(match[2]);
    }
    return types;
}

function skipDedupTypes() {
    const text = fs.readFileSync(path.join(SRC, 'core', 'websocket.js'), 'utf8');
    const block = text.match(/const SKIP_DEDUP_TYPES = new Set\(\[([\s\S]*?)\]\);/);
    if (!block) throw new Error('SKIP_DEDUP_TYPES literal not found in websocket.js');
    const body = block[1].replace(/\/\/.*$/gm, '');
    return new Set([...body.matchAll(/['"]([a-z_]+)['"]/g)].map((m) => m[1]));
}

describe('websocket dedup coverage', () => {
    const subscribed = subscribedTypes();
    const skip = skipDedupTypes();

    it('finds the subscriptions and the skip set it audits', () => {
        expect(subscribed.size).toBeGreaterThan(30);
        expect(skip.has('character_blocks_updated')).toBe(true);
    });

    it('classifies every subscribed message type', () => {
        const unclassified = [...subscribed].filter((t) => !skip.has(t) && !(t in DEDUP_OK));
        // Add to SKIP_DEDUP_TYPES in websocket.js if the same bytes twice within a second must both
        // count; otherwise to DEDUP_OK with a reason.
        expect(unclassified).toEqual([]);
    });

    it('keeps the allowlists honest', () => {
        const stale = Object.keys(DEDUP_OK).filter((t) => !subscribed.has(t) || skip.has(t));
        // No longer subscribed, or already in SKIP_DEDUP_TYPES: remove from the allowlist.
        expect(stale).toEqual([]);
    });
});
