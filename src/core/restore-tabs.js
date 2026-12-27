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

/**
 * When a restore on this device last wrote each key, `{keys: {store: {key: at}}}`. Its prefix keeps it on this device.
 *
 * No entry is ever dropped: a page that has heard nothing can stay open for any length of time, so no age says that
 * nobody still holds the old copy. It grows to one entry per key any restore here has written.
 */
export const LAST_RESTORE_KEY = 'toolasha_local_lastRestore';

/** Held for the length of a restore (`utils/full-backup.js`), so a tab can tell that a restoring one is gone */
export const RESTORE_LOCK = 'toolasha-full-restore';

/** How long the other tabs get to hear of a restore before it writes. They hold their saves in that same turn */
const HEAR_MS = 1000;

/** How long after its lock was let go a restoring tab's messages are still waited for */
const LAST_WORDS_MS = 500;

/** A restore not heard of for this long is over: each of its stores is given up on well before */
const SILENCE_MS = 60 * 1000;

/** How often a record that cannot be read is asked for */
const READ_ATTEMPTS = 3;

/**
 * @param {*} record - What is stored at {@link LAST_RESTORE_KEY}, `{at, keys: [[store, [key]]]}` in an earlier shape
 * @returns {Array<[string, Array<[string, number]>]>} Each store with its keys and when they were written
 */
function restoredKeys(record) {
    const keys = record?.keys;
    if (Array.isArray(keys)) return keys.map(([store, list]) => [store, list.map((key) => [key, record.at])]);
    return Object.entries(keys ?? {}).map(([store, times]) => [store, Object.entries(times)]);
}

/**
 * @param {*} stored - The record on disk
 * @param {Object} added - Keys to note, as a record
 * @returns {Object} Both, each key at its later time
 */
function mergeRecords(stored, added) {
    const stores = new Map();
    for (const [store, entries] of [...restoredKeys(stored), ...restoredKeys(added)]) {
        const times = stores.get(store) ?? new Map();
        stores.set(store, times);
        for (const [key, at] of entries) times.set(key, Math.max(at, times.get(key) ?? at));
    }
    return { keys: Object.fromEntries([...stores].map(([store, times]) => [store, Object.fromEntries(times)])) };
}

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
        /** Every store there is, as of the last time there was a connection to ask */
        this._stores = [];
        /** When a restore this page was closed in the middle of began, as far as it heard; null when none */
        this._cutOffSince = null;
        this._reload = false;
        /** The record could not be read: everything is latched, and there is nothing left to find out */
        this._blind = false;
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
        this._everyStore();
        if (this._open()) this._post({ type: 'hello' });
    }

    /**
     * The page is going away: an open channel can keep it out of the back-forward cache. What is held for another
     * tab's restore is not saved, as that would go over what the restore writes; it stays queued should the page
     * come back.
     */
    close() {
        if (this._own) this._post({ type: 'end', id: this._own.id, cutOff: true });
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
     *
     * A record that cannot be read may name any key, so then nothing more is saved until a reload, and the page says so.
     * @param {number} since - From when it heard nothing, epoch ms
     * @returns {Promise<void>}
     */
    async catchUp(since) {
        const stores = this._everyStore();
        this.listen();
        if (this._blind) return;
        if (this._channel && (await this._mayBeRunning())) await new Promise((r) => setTimeout(r, this.hearMs));
        if (await this._latchRecorded(() => Math.min(since, this._cutOffSince ?? since), stores)) this._tell();
    }

    /**
     * A page whose connection is gone still names them all: an empty list would latch nothing, and what a dead tab
     * restored would be saved over once the connection is back.
     * @returns {Array<string>} Every store there is, as far as this page has seen
     * @private
     */
    _everyStore() {
        const names = Array.from(this._storage.db?.objectStoreNames ?? []);
        if (names.length > 0) this._stores = names;
        return this._stores;
    }

    /**
     * Latch every key the record says was restored from some moment on. Everything, if it cannot be read.
     * @param {() => number} from - That moment, epoch ms; asked once the record is read
     * @param {Array<string>} stores - Every store there is, as of before the read
     * @returns {Promise<boolean>} False when the page was closed meanwhile, so that it is still to find out
     * @private
     */
    async _latchRecorded(from, stores) {
        if (this._blind) return true;
        let probed = null;
        for (let attempt = 0; attempt < READ_ATTEMPTS && !probed && !this._blind; attempt += 1) {
            if (attempt > 0) await new Promise((r) => setTimeout(r, this.hearMs));
            probed = await this._storage.tryGet(LAST_RESTORE_KEY, 'settings');
            // Closed again: the next one finds out. Not for a later catch-up having begun, as a read that never
            // answers begins one itself (the connection is reopened), and none would ever get as far as saying so
            if (this._storage._closingForTeardown) return false;
        }
        if (this._blind) return true;
        if (!probed) {
            this._blind = true;
            console.warn(
                '[RestoreTabs] Cannot tell what was restored without this page; it saves nothing until reload'
            );
            this._storage.finishRestore(stores);
            this._reload = true;
            this._elsewhere = true;
        }
        const since = from();
        for (const [store, entries] of restoredKeys(probed?.value)) {
            const keys = entries.filter(([, at]) => at >= since).map(([key]) => key);
            if (keys.length > 0) this._latch(store, keys);
        }
        return true;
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
     * @returns {Promise<{writing: (store: string, keys: Iterable<string>) => Promise<void>,
     *   landed: (store: string, keys: Iterable<string>) => Promise<void>, end: () => Promise<void>}>} To say that a
     *   store is about to be written, that it was, and that the restore is over (always, however it ended). Each
     *   resolves once the record for frozen pages is written, or could not be; none rejects
     */
    async announce(stores) {
        const at = Date.now();
        const own = { id: `${at}-${Math.random().toString(36).slice(2)}`, at, stores, landed: [] };
        /** store -> keys this restore has written or is about to */
        const touched = new Map();
        const add = (store, keys) => touched.set(store, new Set([...(touched.get(store) ?? []), ...keys]));
        this._own = own;
        if (this._open()) {
            this._post({ type: 'begin', id: own.id, at, stores });
            await new Promise((resolve) => setTimeout(resolve, this.hearMs));
        }
        return {
            writing: (store, keys) => {
                add(store, keys);
                return this._note(touched);
            },
            landed: (store, keys) => {
                const list = [...keys];
                this._reload = true;
                own.landed.push([store, list]);
                add(store, list);
                this._post({ type: 'landed', id: own.id, store, keys: list });
                return this._note(touched);
            },
            end: async () => {
                if (this._own === own) this._own = null;
                this._post({ type: 'end', id: own.id });
                await this._note(touched);
            },
        };
    }

    /**
     * Note for frozen pages what a restore has written. Every key is stamped anew each time, before a store is written
     * as well as after it: a restoring tab may die between the two, and a page that heard nothing from some moment on
     * must find a time no earlier than the one the data landed at. A time that is too late only costs a reload.
     * @param {Map<string, Set<string>>} touched - store -> keys
     * @returns {Promise<void>} Never rejects; the restore does not depend on it
     * @private
     */
    async _note(touched) {
        if (touched.size === 0) return;
        const at = Date.now();
        const added = {
            keys: Object.fromEntries(
                [...touched].map(([store, keys]) => [store, Object.fromEntries([...keys].map((key) => [key, at]))])
            ),
        };
        try {
            const written = await this._storage.putAll(
                'settings',
                { [LAST_RESTORE_KEY]: added },
                // Merged in the writing transaction: an earlier restore's keys stay
                { bypassRestoreLatch: true, folds: { [LAST_RESTORE_KEY]: mergeRecords } }
            );
            if (written !== 1) console.warn('[RestoreTabs] Could not note the restore for a frozen page');
        } catch (error) {
            console.warn('[RestoreTabs] Could not note the restore for a frozen page:', error);
        }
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
            this._post({ type: 'begin', id: own.id, at: own.at, stores: own.stores });
            for (const [store, keys] of own.landed) this._post({ type: 'landed', id: own.id, store, keys });
        } else if (message?.type === 'begin' && Array.isArray(message.stores)) {
            this._hold(message.id, message.stores, message.at);
        } else if (message?.type === 'landed' && Array.isArray(message.keys)) {
            this._latch(message.store, message.keys);
            this._theirs.get(message.id)?.heard();
        } else if (message?.type === 'end') {
            // Closed in the middle of it, that tab may have written a store it never told of
            if (message.cutOff && this._theirs.has(message.id)) void this._giveUpOn(message.id);
            else this._release(message.id);
            // One given up on as silent has nothing left to release, and may have written since
            this._tell();
        }
    }

    /**
     * Another tab is about to restore: hold the saves queued here and the writes to those stores, in this very turn.
     *
     * Nothing is landed first. This can be heard late, with stores already restored, and a queued value written now
     * would go over them. `_latch` drops what is queued for a restored key, and the rest is saved at the end.
     * @param {string} id - Its restore
     * @param {Array<string>} stores - The stores it may write
     * @param {number} [at] - When it began, epoch ms: this can be heard long after
     * @private
     */
    _hold(id, stores, at) {
        if (this._theirs.has(id)) return;
        let timer = null;
        const theirs = {
            since: Math.min(Date.now(), Number.isFinite(at) ? at : Infinity),
            letGo: this._storage.holdWrites(new Map(stores.map((store) => [store, null]))),
            heard: () => {
                clearTimeout(timer);
                timer = setTimeout(() => this._giveUpOn(id), SILENCE_MS);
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
            setTimeout(() => this._giveUpOn(id), LAST_WORDS_MS);
        })().catch(() => {});
    }

    /**
     * Another tab's restore stopped without saying it was over. It may have written a store and died before telling,
     * so the record says what it wrote, and this page's saves wait until that is read.
     * @param {string} id - Its restore
     * @returns {Promise<void>} Never rejects
     * @private
     */
    async _giveUpOn(id) {
        const theirs = this._theirs.get(id);
        if (!theirs || theirs.asking) return;
        theirs.asking = true;
        try {
            const stores = this._everyStore();
            // Closed meanwhile, it is no longer held for, and a page that comes back asks from when it began
            await this._latchRecorded(() => theirs.since, stores);
        } catch (error) {
            console.error('[RestoreTabs] Looking for what a silent tab restored failed:', error);
        }
        this._release(id);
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
