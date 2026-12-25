/**
 * A backup restore and the other open tabs.
 *
 * Every tab keeps its own copy of the saved data in memory and writes it back. The restoring tab latches what it
 * restored (`storage.finishRestore`), but another tab knew nothing of it, and its next save put the old value over the
 * restored one after the restore had reported success.
 *
 * So the restoring tab says what it is doing. Before the first store, the others hold what they have queued and their
 * writes to the stores in the backup; as each store lands they latch its keys as the restoring tab does; when
 * it ends, or dies, they let the rest go. A tab opened meanwhile asks. A page the browser had frozen away reads what
 * was restored without it from {@link LAST_RESTORE_KEY}.
 */

const CHANNEL = 'toolasha-restore-tabs';

/** What the last restore on this device wrote, `{at, keys: [[store, [key]]]}`. Its prefix keeps it on this device */
export const LAST_RESTORE_KEY = 'toolasha_local_lastRestore';

/** Held for the length of a restore (`utils/full-backup.js`), so a tab can tell that a restoring one is gone */
export const RESTORE_LOCK = 'toolasha-full-restore';

/** How long the other tabs get to hear of a restore before it writes. They hold their saves in that same turn */
const HEAR_MS = 1000;

/** How long after its lock was let go a restoring tab's messages are still waited for */
const LAST_WORDS_MS = 500;

/** A restore not heard of for this long is over: each of its stores is given up on well before */
const SILENCE_MS = 60 * 1000;

/** One tab's side of a restore: telling the others about its own, and heeding theirs. */
export class RestoreTabs {
    /** @param {Object} storage - The storage module this page saves through */
    constructor(storage) {
        this._storage = storage;
        this._channel = null;
        this.hearMs = HEAR_MS;
        /** This tab's restore, while it runs: `{id, stores, landed}` */
        this._own = null;
        /** Other tabs' restores this one holds its writes for, by id */
        this._theirs = new Map();
        /** When a restore this page was closed in the middle of began, as far as it heard; null when none */
        this._cutOffSince = null;
        this._reload = false;
        this._listeners = new Set();
        /** Another tab restored something under this page, and whether the listeners have been told */
        this._elsewhere = false;
        this._told = false;
    }

    /**
     * Whether a restore, here or in another tab, replaced data this page still holds the old copy of. Only a reload
     * ends that.
     * @returns {boolean} True until the page reloads
     */
    needsReload() {
        return this._reload;
    }

    /**
     * Be told, once, that another tab restored data under this page, when that restore is over: a page reloaded
     * while later stores are still being written would load a mix. Told at once if it already is.
     * @param {() => void} listener - Called once
     */
    onRestored(listener) {
        if (this._told) listener();
        else this._listeners.add(listener);
    }

    /** Start hearing other tabs' restores, and ask whether one is running. */
    listen() {
        if (this._open()) this._post({ type: 'hello' });
    }

    /**
     * The page is going away: an open channel can keep it out of the back-forward cache. What is held for another
     * tab's restore is not saved, as that would go over what the restore writes; it stays queued should the page
     * come back.
     */
    close() {
        if (this._own) this._post({ type: 'end', id: this._own.id });
        // Its last words may be on their way still: it can have ended before this page closed
        for (const { since } of this._theirs.values()) this._cutOffSince = Math.min(this._cutOffSince ?? since, since);
        for (const id of [...this._theirs.keys()]) if (this._forget(id)) this._storage.dropHold();
        if (!this._channel) return;
        this._channel.onmessage = null;
        this._channel.close();
        this._channel = null;
    }

    /**
     * A page that heard nothing for a while (see `storage._catchUp`): hear of a restore running now, then
     * latch what one that ended meanwhile restored. The caller holds every save until this is done.
     *
     * In that order: a restore that ends after the question was asked is heard, and one that ended before it has
     * left its record. One is running if its lock is held; with no locks to ask, the answer is waited for.
     * @param {number} since - From when it heard nothing, epoch ms
     * @returns {Promise<void>}
     */
    async catchUp(since) {
        this.listen();
        if (this._channel && (await this._mayBeRunning())) await new Promise((r) => setTimeout(r, this.hearMs));
        const probed = await this._storage.tryGet(LAST_RESTORE_KEY, 'settings');
        const last = probed?.found ? probed.value : null;
        if (last?.at >= Math.min(since, this._cutOffSince ?? since) && Array.isArray(last.keys))
            for (const [store, keys] of last.keys) this._latch(store, keys);
        this._tell();
    }

    /**
     * @returns {Promise<boolean>} False only when no tab is restoring
     * @private
     */
    async _mayBeRunning() {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (typeof locks?.query !== 'function') return true;
        try {
            // A restore still waiting for the lock says so itself once it has it
            return ((await locks.query()).held ?? []).some((lock) => lock.name === RESTORE_LOCK);
        } catch {
            return true;
        }
    }

    /**
     * Tell the other tabs a restore is about to write, and give them {@link HEAR_MS} to hear it. One too busy to
     * hear in time holds its saves from when it does.
     * @param {Array<string>} stores - The stores it may write
     * @returns {Promise<{landed: (store: string, keys: Iterable<string>) => void, end: () => Promise<void>}>} To say
     *   that a store was written, and that the restore is over (always, however it ended)
     */
    async announce(stores) {
        const own = { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, stores, landed: [] };
        this._own = own;
        if (this._open()) {
            this._post({ type: 'begin', id: own.id, stores });
            await new Promise((resolve) => setTimeout(resolve, this.hearMs));
        }
        return {
            landed: (store, keys) => {
                const list = [...keys];
                this._reload = true;
                own.landed.push([store, list]);
                this._post({ type: 'landed', id: own.id, store, keys: list });
            },
            end: async () => {
                if (this._own === own) this._own = null;
                this._post({ type: 'end', id: own.id });
                if (own.landed.length === 0) return;
                const last = { at: Date.now(), keys: own.landed };
                try {
                    await this._storage.putAll('settings', { [LAST_RESTORE_KEY]: last }, { bypassRestoreLatch: true });
                } catch (error) {
                    // For a frozen page only; the restore itself has landed
                    console.warn('[RestoreTabs] Could not note the restore for a frozen page:', error);
                }
            },
        };
    }

    /**
     * @returns {boolean} Whether there is a channel to the other tabs
     * @private
     */
    _open() {
        if (this._channel) return true;
        // A page only: under the test runner an open channel would hold the process up
        if (typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return false;
        try {
            this._channel = new BroadcastChannel(CHANNEL);
            this._channel.unref?.();
            this._channel.onmessage = (event) => this._hear(event?.data);
            return true;
        } catch (error) {
            console.warn('[RestoreTabs] Other tabs cannot be told of a restore:', error);
            return false;
        }
    }

    /**
     * @param {Object} message - What to tell the other tabs
     * @private
     */
    _post(message) {
        try {
            this._channel?.postMessage(message);
        } catch (error) {
            console.warn('[RestoreTabs] Telling the other tabs of a restore failed:', error);
        }
    }

    /**
     * @param {*} message - What another tab said
     * @private
     */
    _hear(message) {
        const own = this._own;
        if (message?.type === 'hello') {
            if (!own) return;
            this._post({ type: 'begin', id: own.id, stores: own.stores });
            for (const [store, keys] of own.landed) this._post({ type: 'landed', id: own.id, store, keys });
        } else if (message?.type === 'begin' && Array.isArray(message.stores)) {
            this._hold(message.id, message.stores);
        } else if (message?.type === 'landed' && Array.isArray(message.keys)) {
            this._latch(message.store, message.keys);
            this._theirs.get(message.id)?.heard();
        } else if (message?.type === 'end') this._release(message.id);
    }

    /**
     * Another tab is about to restore: hold the saves queued here and the writes to those stores, in this very turn.
     *
     * Nothing is landed first. This can be heard late, with stores already restored, and a queued value written now
     * would go over them. `_latch` drops what is queued for a restored key, and the rest is saved at the end.
     * @param {string} id - Its restore
     * @param {Array<string>} stores - The stores it may write
     * @private
     */
    _hold(id, stores) {
        if (this._theirs.has(id)) return;
        let timer = null;
        const theirs = {
            since: Date.now(),
            letGo: this._storage.holdWrites(new Map(stores.map((store) => [store, null]))),
            heard: () => {
                clearTimeout(timer);
                timer = setTimeout(() => this._release(id), SILENCE_MS);
            },
            stop: () => clearTimeout(timer),
        };
        this._theirs.set(id, theirs);
        this._storage.holdQueue();
        theirs.heard();
        this._releaseWhenGone(id);
    }

    /**
     * Let the held writes go once the restoring tab has let go of its lock, whether or not it said it was done.
     * @param {string} id - Its restore
     * @private
     */
    _releaseWhenGone(id) {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (typeof locks?.request !== 'function') return;
        // Refused, the silence timer does it
        (async () => {
            await locks.request(RESTORE_LOCK, { mode: 'shared' }, () => {});
            // Its last words can still be on their way
            setTimeout(() => this._release(id), LAST_WORDS_MS);
        })().catch(() => {});
    }

    /**
     * Another tab's restore is over: what it did not write is this page's to save again.
     * @param {string} id - Its restore
     * @private
     */
    _release(id) {
        if (!this._forget(id)) return;
        this._tell();
        this._storage.endRestore().catch((error) => {
            console.warn('[RestoreTabs] Saving what was held during a restore failed:', error);
        });
    }

    /**
     * Stop holding this page's writes for another tab's restore.
     * @param {string} id - Its restore
     * @returns {boolean} False when it was not being held for
     * @private
     */
    _forget(id) {
        const theirs = this._theirs.get(id);
        if (!theirs) return false;
        this._theirs.delete(id);
        theirs.stop();
        theirs.letGo();
        return true;
    }

    /**
     * Another tab restored these keys: this page's copies of them are old.
     * @param {string} store - Object store
     * @param {Array<string>} keys - The keys
     * @private
     */
    _latch(store, keys) {
        this._storage.finishRestore(new Map([[store, new Set(keys)]]));
        this._reload = true;
        this._elsewhere = true;
    }

    /**
     * Tell the listeners of a restore made elsewhere, once none is running.
     * @private
     */
    _tell() {
        if (this._told || !this._elsewhere || this._theirs.size > 0) return;
        this._told = true;
        for (const listener of this._listeners) {
            try {
                listener();
            } catch (error) {
                console.error('[RestoreTabs] A restore listener failed:', error);
            }
        }
        this._listeners.clear();
    }
}
