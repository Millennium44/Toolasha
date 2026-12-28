/**
 * Whether what the lab draws with is behind the game (plan item R8). The lab has no network, so "the game" is the newest
 * of what has been fetched into `.cache/game-bundle`: a patch nobody has fetched since cannot be seen from here.
 *
 * The harvested pages are not looked at: only `stop-test.mjs` uses them, and it makes them anew from the tests each time.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const REFRESH = 'npm run audit:names -- --fetch';

const day = (date) => new Date(date).toISOString().slice(0, 10);

/**
 * @param {Object} seen
 * @param {Array<{kind: string, name: string, date: Date}>} seen.drawn - The client and stylesheet the lab draws with
 * @param {Array<{kind: string, name: string, date: Date}>} seen.cached - Every client and stylesheet in the cache
 * @param {{name: string, date: Date, version: string|undefined}} seen.data - The static game data: when its file was
 *   saved, and the game's own `versionTimestamp`. Only the first is held against the client's date: both say when we
 *   took a copy, so saving the data again clears the warning
 * @returns {string[]} A warning each; empty when nothing is behind
 */
export function staleness({ drawn, cached, data }) {
    const out = [];
    for (const used of drawn) {
        const newest = cached
            .filter((file) => file.kind === used.kind)
            .reduce((best, file) => (file.date > best.date ? file : best), used);
        if (newest.name === used.name) continue;
        out.push(
            `OLD GAME FILES: drawn with ${used.name} (fetched ${day(used.date)}), but ${newest.name} ` +
                `(fetched ${day(newest.date)}) is cached. Refresh: ${REFRESH}`
        );
    }
    const client = drawn.find((file) => file.kind === 'client');
    if (client && day(data.date) < day(client.date)) {
        out.push(
            `OLD GAME DATA: ${data.name} was saved ${day(data.date)} (game version ${data.version ?? 'undated'}), ` +
                `the game files (${client.name}) on ${day(client.date)}. Items and figures added since may be missing. ` +
                'From a test tab, save Toolasha.Core.dataManager.getInitClientData() as .cache/game-data/init_client_data.json'
        );
    }
    return out;
}

const KINDS = { client: /^main\.[0-9a-f]+\.chunk\.js$/, stylesheet: /^main\.[0-9a-f]+\.chunk\.css$/ };

/**
 * @param {string} cacheDir - `.cache/game-bundle`: its `index.html` names what is drawn with, its files' times say when
 *   each was fetched
 * @param {{name: string, date: Date, version: string|undefined}} data
 * @returns {string[]} From `staleness`
 */
export function freshness(cacheDir, data) {
    const html = readFileSync(join(cacheDir, 'index.html'), 'utf8');
    const names = readdirSync(cacheDir);
    const file = (kind, name) => ({ kind, name, date: statSync(join(cacheDir, name)).mtime });
    const drawn = [];
    const cached = [];
    const missing = [];
    for (const [kind, pattern] of Object.entries(KINDS)) {
        cached.push(...names.filter((name) => pattern.test(name)).map((name) => file(kind, name)));
        const named = html.match(new RegExp(`static/(?:js|css)/(${pattern.source.slice(1, -1)})`))?.[1];
        if (named && existsSync(join(cacheDir, named))) drawn.push(file(kind, named));
        else missing.push(`GAME FILES NOT CHECKED: the ${kind} that index.html names is not cached. ${REFRESH}`);
    }
    return [...missing, ...staleness({ drawn, cached, data })];
}
