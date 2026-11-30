/**
 * What the performance export says about cross-device sync: the recent trace, whether this tab leads,
 * whether the two "something is held back" markers are set, and when a push and a pull last succeeded.
 *
 * Kept apart from `sync-manager.js` so the summary can be built and tested from injected parts, and so
 * what leaves the script is decided in one small place: only whitelisted trace fields, and the markers
 * as true/false. Never the gist id, the token, or a marker's contents.
 */

/** How many trace events the export carries */
export const SYNC_TRACE_SHOWN = 25;

/**
 * A marker read as a flag.
 * @param {{found: boolean, value: *}|null} read - A `tryGet` result; null means the store could not be read
 * @returns {boolean|null} True when set, false when absent, null when unreadable
 */
function flagOf(read) {
    if (!read) return null;
    return Boolean(read.found && read.value);
}

/**
 * Build the sync summary.
 * @param {Object} parts - Everything the summary reads, injected
 * @param {Array<Object>} parts.trace - The sync trace, oldest first
 * @param {boolean} parts.isLeader - Whether this tab is the sync leader
 * @param {boolean} parts.enabled - Whether sync is turned on
 * @param {function(string): Promise<{found: boolean, value: *}|null>} parts.readKey - Reads a key of the settings store
 * @returns {Promise<Object>} JSON-safe summary
 */
export async function summarizeSync({ trace, isLeader, enabled, readKey }) {
    const lastOk = (label) =>
        trace.findLast((entry) => entry.event === label && entry.ok === true && entry.reason == null)?.at ?? null;
    const read = async (key) => {
        try {
            return await readKey(key);
        } catch {
            return null;
        }
    };
    const [held, unapplied] = await Promise.all([read('toolasha_sync_mergeHeld'), read('toolasha_sync_unapplied')]);
    return {
        available: true,
        enabled: Boolean(enabled),
        isLeader: Boolean(isLeader),
        mergeHeld: flagOf(held),
        unapplied: flagOf(unapplied),
        lastOkPush: lastOk('push'),
        lastOkPull: lastOk('pull'),
        trace: trace.slice(-SYNC_TRACE_SHOWN).map((entry) => ({
            at: entry.at ?? null,
            event: entry.event ?? null,
            ok: entry.ok ?? null,
            reason: entry.reason ?? null,
            isLeader: entry.isLeader ?? null,
        })),
    };
}
