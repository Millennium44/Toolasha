/**
 * The static game data, from a file git ignores. Node only: the builders take the data as an argument, so a browser
 * that already has it never needs this module.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Looked for in this order, under the checkout's root */
export const GAME_DATA_PATHS = ['.cache/game-data/init_client_data.json', 'dist/live-icd.json'];

/**
 * @param {string} root - Checkout that holds the ignored files (a worktree has none of them)
 * @returns {{data: Object, path: string}|null} Null when neither file is there; the builders then use their own list
 */
export function loadGameData(root) {
    for (const path of GAME_DATA_PATHS) {
        const full = join(root, path);
        if (existsSync(full)) return { data: JSON.parse(readFileSync(full, 'utf8')), path };
    }
    return null;
}
