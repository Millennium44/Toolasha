/**
 * One writer per shared chat history record per browser profile.
 *
 * A public channel's record and a guild's record are shared by every game tab
 * that shows that channel or guild, and each write is a read-merge-write of the
 * whole record. With four characters open, four tabs did that to the same
 * record every few seconds. Now one tab per record writes it: whichever holds
 * the record's Web Lock (the pattern `features/sync/sync-manager.js` uses for
 * its leader). The other tabs keep their lines in memory, hand them to the
 * writer over a BroadcastChannel, and write their own copy only when they
 * leave the page, when they are handed the lock, or when no write of theirs has
 * landed for {@link STALE_HANDOFF_MS}. Merges are by message identity, so a
 * line two tabs write collapses into one.
 *
 * The lock is per record (its name carries the record key, so the guild id or
 * the channel), never one per device: a tab writing guild A's record neither
 * waits on nor stands in for a tab writing guild B's.
 *
 * Everything here is bound to the page's origin by construction: Web Locks and
 * BroadcastChannel are per origin, like the IndexedDB the records live in, so
 * a tab on the test server and one on the live game (another origin) never see
 * each other's locks, hand-offs or records. The lock and channel names also
 * carry `location.host`, so that holds even where a page's origin and host
 * were ever to disagree. Nothing here uses Tampermonkey storage, which is
 * shared across sites.
 *
 * Without Web Locks or BroadcastChannel (or outside a page) every tab writes
 * its own copy, as before.
 */

/** Prefix of each record's writer lock name. */
const LOCK_PREFIX = 'toolasha-chat-history-writer';

/** Prefix of the hand-off channel's name. */
const CHANNEL_PREFIX = 'toolasha-chat-history-handoff';

/**
 * How long a tab that is not a record's writer keeps its lines for that record
 * only in memory and in hand-offs before it writes them itself: a bound on
 * what a writer that stopped taking hand-offs (frozen, its read failing) can
 * cost when this tab is then killed without a page-close.
 */
export const STALE_HANDOFF_MS = 10 * 60 * 1000;

/**
 * The name of a record's writer lock.
 * @param {string} host - The page's host
 * @param {string} recordKey
 * @returns {string}
 */
export function writerLockName(host, recordKey) {
    return `${LOCK_PREFIX}:${host}:${recordKey}`;
}

/**
 * The name of the hand-off channel.
 * @param {string} host - The page's host
 * @returns {string}
 */
export function handoffChannelName(host) {
    return `${CHANNEL_PREFIX}:${host}`;
}

/**
 * What the page offers for coordinating writers, or null when it cannot (every
 * tab then writes, as before). Only in a page: outside one there are no other
 * tabs to coordinate with.
 * @returns {{host: string, locks: LockManager, openChannel: (name: string) => BroadcastChannel}|null}
 */
export function defaultWriterEnvironment() {
    try {
        if (typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return null;
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (!locks || typeof locks.request !== 'function') return null;
        const host = window.location?.host || '';
        return { host, locks, openChannel: (name) => new BroadcastChannel(name) };
    } catch {
        return null;
    }
}

/**
 * The writer locks one game tab holds or queues for, and the hand-off channel.
 */
export class RecordWriters {
    /**
     * @param {ReturnType<typeof defaultWriterEnvironment>} env
     * @param {{onGranted: (key: string) => void, onHandoff: (key: string, payload: object) => void}} hooks
     */
    constructor(env, hooks) {
        this.env = env;
        this.hooks = hooks;
        /** @type {Map<string, {held: boolean, refused: boolean, release: () => void, controller: AbortController|null}>} */
        this.claims = new Map();
        this.closed = false;
        this.channel = null;
        if (!env) return;
        try {
            this.channel = env.openChannel(handoffChannelName(env.host));
            this.channel.onmessage = (event) => this._receive(event?.data);
        } catch (error) {
            console.warn('[ChatHistoryWriter] No hand-off channel; every tab writes its own copy:', error);
            this.env = null;
            this.channel = null;
        }
    }

    /** Whether tabs are coordinated at all. */
    get coordinated() {
        return Boolean(this.env) && !this.closed;
    }

    /**
     * Whether this tab writes a record: it holds the record's lock, its request
     * was refused (it then writes, as with no locks), or tabs are not coordinated.
     * @param {string} key
     * @returns {boolean}
     */
    isWriter(key) {
        if (!this.coordinated) return true;
        const claim = this.claims.get(key);
        return Boolean(claim && (claim.held || claim.refused));
    }

    /**
     * Whether this tab holds a record's lock (not merely writes for want of one).
     * @param {string} key
     * @returns {boolean}
     */
    holds(key) {
        return Boolean(this.claims.get(key)?.held);
    }

    /**
     * Queue for a record's lock, once. Granted, the tab is its writer until
     * {@link release}; `onGranted` is then called so it writes what it holds.
     * @param {string} key
     */
    want(key) {
        if (!this.coordinated || !key || this.claims.has(key)) return;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        const claim = { held: false, refused: false, release, controller };
        this.claims.set(key, claim);
        const refuse = (error) => {
            if (this.claims.get(key) !== claim || claim.held) return;
            console.warn('[ChatHistoryWriter] Could not take a writer lock; this tab writes its own copy:', error);
            claim.refused = true;
            this.hooks.onGranted(key);
        };
        let granted;
        try {
            granted = this.env.locks.request(
                writerLockName(this.env.host, key),
                controller ? { signal: controller.signal } : {},
                async () => {
                    if (this.claims.get(key) !== claim) return;
                    claim.held = true;
                    this.hooks.onGranted(key);
                    await held;
                }
            );
        } catch (error) {
            refuse(error);
            return;
        }
        Promise.resolve(granted).catch((error) => {
            if (error?.name === 'AbortError') return;
            refuse(error);
        });
    }

    /**
     * Give up a record's lock, or stop queueing for it.
     * @param {string} key
     */
    release(key) {
        const claim = this.claims.get(key);
        if (!claim) return;
        this.claims.delete(key);
        claim.release();
        claim.controller?.abort();
    }

    /**
     * Hand lines for a record to whichever tab writes it. Fire and forget: the
     * sender keeps them until a write of its own lands them.
     * @param {string} key
     * @param {{tabs: Record<string, Array<string>>, live: Record<string, number>,
     *   decisions: Array<{tabKey: string, id: string, deleted: boolean, at: number}>}} payload
     * @returns {boolean} Whether it was sent
     */
    handOff(key, payload) {
        if (!this.coordinated || !this.channel) return false;
        try {
            this.channel.postMessage({ type: 'chat-history-lines', host: this.env.host, key, ...payload });
            return true;
        } catch (error) {
            console.warn('[ChatHistoryWriter] Could not hand lines to the writer:', error);
            return false;
        }
    }

    /**
     * A hand-off from another tab: taken only for a record this tab holds the lock of.
     * @param {*} data
     */
    _receive(data) {
        if (this.closed || !data || data.type !== 'chat-history-lines') return;
        if (data.host !== this.env?.host || typeof data.key !== 'string' || !this.holds(data.key)) return;
        try {
            this.hooks.onHandoff(data.key, data);
        } catch (error) {
            console.error('[ChatHistoryWriter] Could not take a hand-off:', error);
        }
    }

    /** Release every lock and close the channel. */
    close() {
        this.closed = true;
        for (const key of [...this.claims.keys()]) this.release(key);
        try {
            this.channel?.close();
        } catch {
            // Already closed.
        }
        this.channel = null;
    }
}
