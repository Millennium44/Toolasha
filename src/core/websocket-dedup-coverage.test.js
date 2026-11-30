/**
 * Audit of the websocket duplicate filter.
 *
 * websocket.js drops a message whose first 100 characters match a recent one, unless its type is in
 * SKIP_DEDUP_TYPES. That is right for a message that really arrives twice, and wrong for any type
 * where a repeat is meaningful or the payload differs only past character 100 (a whole-state
 * replacement, or a delta list opening with the same row). character_blocks_updated was missing from
 * the set and a block repeated after an unblock was dropped.
 *
 * Every type some module subscribes to must be classified here: in SKIP_DEDUP_TYPES, in DEDUP_OK
 * (with the reason a repeat or a shared prefix cannot matter), or in TODO_REVIEW (a candidate for
 * SKIP_DEDUP_TYPES the maintainer has not decided). A new subscription fails until it is classified.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Types whose repeat, or shared 100-character prefix, cannot lose anything. One reason each. */
const DEDUP_OK = {
    chat_message_received: 'every line carries its own id and timestamp, so two lines never agree on the prefix',
    cancel_character_action: 'a signal; the only handler resets a session, which is idempotent',
    init_character_data: 'one per login, and the dedup key is per socket, so a new connection is never a repeat',
};

/** Candidates for SKIP_DEDUP_TYPES the maintainer has not ruled on. Passing here is not a verdict. */
const TODO_REVIEW = {
    skills_updated:
        'TODO-review: delta rows merged by skillHrid; same skill twice differs in experience, past the prefix',
    guild_characters_updated: 'TODO-review: whole guildCharacterMap replacement; a change far down shares the prefix',
    guild_trial_signup_updated: 'TODO-review: per-character delta; characterId opens it, the changed trial follows',
    collections_updated: 'TODO-review: delta of whole rows; a count changed on the same first row shares the prefix',
    monsters_updated: 'TODO-review: whole bestiary list; counts change down the list',
    loot_log_updated: 'TODO-review: whole log list; an entry changed or appended past the first row shares the prefix',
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
        const unclassified = [...subscribed].filter((t) => !skip.has(t) && !(t in DEDUP_OK) && !(t in TODO_REVIEW));
        // Add to SKIP_DEDUP_TYPES in websocket.js if a repeat is meaningful or the payload differs past
        // character 100 (whole-state replacement, delta list); otherwise to DEDUP_OK with a reason.
        expect(unclassified).toEqual([]);
    });

    it('keeps the allowlists honest', () => {
        const stale = [...Object.keys(DEDUP_OK), ...Object.keys(TODO_REVIEW)].filter(
            (t) => !subscribed.has(t) || skip.has(t)
        );
        // No longer subscribed, or already in SKIP_DEDUP_TYPES: remove from the allowlist.
        expect(stale).toEqual([]);
    });
});
