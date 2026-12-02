/**
 * Sync Who
 *
 * Which game tab leads cross-device sync, asked from any one tab's console
 * (`Toolasha.debug.syncLeader()`). Every tab answers an `ask` on a
 * `BroadcastChannel` with its character and whether it holds the leader lock;
 * the asking tab's own responder answers too, since a second channel object in
 * the same tab receives what the first posts. Message handlers run on time in a
 * hidden tab, where timers are throttled, so a background leader still answers.
 *
 * Nothing here is persisted, and nothing runs until someone asks.
 */

/** BroadcastChannel name. Toolasha-scoped; nothing else should post on it. */
export const SYNC_WHO_CHANNEL = 'toolasha-sync-who';

/** How long an ask waits for answers */
export const SYNC_WHO_WAIT_MS = 1500;

/** A random id for this page load, so the asking tab can mark itself */
const ownTabId = Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

/**
 * Open a channel, or null where BroadcastChannel is missing or refuses.
 * @param {Function} [createChannel] - `(name) => channel`, for tests
 * @returns {Object|null} Channel
 */
function openChannel(createChannel) {
    try {
        if (createChannel) return createChannel(SYNC_WHO_CHANNEL);
        if (typeof BroadcastChannel !== 'function') return null;
        return new BroadcastChannel(SYNC_WHO_CHANNEL);
    } catch {
        return null;
    }
}

/**
 * Answer asks from other tabs (and this one).
 * @param {() => Object} getState - This tab's state now: `{character, isLeader, enabled, visible}`
 * @param {Object} [options] - Options
 * @param {Function} [options.createChannel] - `(name) => channel`, for tests
 * @param {string} [options.tabId] - This tab's id, for tests
 * @returns {() => void} Stops answering and closes the channel
 */
export function startSyncWhoResponder(getState, { createChannel, tabId = ownTabId } = {}) {
    const channel = openChannel(createChannel);
    if (!channel) return () => {};
    channel.onmessage = (event) => {
        const message = event?.data;
        if (!message || message.type !== 'ask' || typeof message.id !== 'string') return;
        let state;
        try {
            state = getState();
        } catch {
            state = { error: true };
        }
        try {
            channel.postMessage({ type: 'answer', id: message.id, tabId, ...state });
        } catch {
            // An uncloneable answer skips this ask only
        }
    };
    return () => {
        channel.onmessage = null;
        try {
            channel.close();
        } catch {
            // Already closed
        }
    };
}

/**
 * Ask every tab and wait for the answers.
 * @param {Object} [options] - Options
 * @param {number} [options.waitMs] - How long to wait
 * @param {Function} [options.createChannel] - `(name) => channel`, for tests
 * @param {Function} [options.wait] - `(ms) => Promise`, for tests
 * @returns {Promise<Array<Object>|null>} One answer per tab, or null with no BroadcastChannel
 */
export async function askSyncWho({
    waitMs = SYNC_WHO_WAIT_MS,
    createChannel,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
    const channel = openChannel(createChannel);
    if (!channel) return null;
    const id = Math.random().toString(36).slice(2);
    const answers = new Map();
    channel.onmessage = (event) => {
        const message = event?.data;
        if (message?.type === 'answer' && message.id === id && typeof message.tabId === 'string') {
            answers.set(message.tabId, message);
        }
    };
    try {
        channel.postMessage({ type: 'ask', id });
        await wait(waitMs);
    } finally {
        channel.onmessage = null;
        try {
            channel.close();
        } catch {
            // Already closed
        }
    }
    return [...answers.values()];
}

/**
 * The answers as console text, the leader first.
 * @param {Array<Object>|null} answers - From `askSyncWho`
 * @param {Object} [options] - Options
 * @param {string} [options.selfId] - The asking tab's id
 * @param {number|null} [options.locksHeld] - How many hold the leader lock (from `navigator.locks.query`), or null
 * @returns {string} One line per tab
 */
export function formatSyncWho(answers, { selfId = ownTabId, locksHeld = null } = {}) {
    if (answers === null) return 'This browser has no BroadcastChannel, so tabs cannot be asked.';
    const rows = [...answers].sort((a, b) => Number(Boolean(b.isLeader)) - Number(Boolean(a.isLeader)));
    const lines = rows.map((answer) => {
        const parts = [
            answer.isLeader ? 'LEADER ' : '       ',
            answer.character || '(no character)',
            answer.visible === 'hidden' ? ' [background]' : '',
            answer.enabled === false ? ' [sync off]' : '',
            answer.tabId === selfId ? ' <- this tab' : '',
        ];
        return parts.join('');
    });
    if (!rows.some((answer) => answer.isLeader)) {
        lines.push(
            locksHeld
                ? 'No answering tab leads, but the leader lock is held: the leader runs an older build. Reload it.'
                : 'No tab leads sync right now.'
        );
    }
    return lines.join('\n');
}

export const ownSyncWhoTabId = ownTabId;
