/**
 * Edits a tab has made that no write is known to have landed yet, and the fold that puts them into whatever is
 * stored by the time a write runs.
 *
 * For a record several tabs write that a tab reads once and then edits: writing the whole copy would undo an edit
 * another tab (or a sync pull) saved since, and one written after a read that failed would replace every stored
 * entry with a small list. An edit is kept here until a transaction that carried it commits, so a write the store
 * refused goes out again with the next save. The commit is what `onLanded` reports, never the write's promise: the
 * promise answers "failed" for a write that a later retry lands or that commits after its timeout, and an edit still
 * owed after it landed would be written again over what another tab chose since.
 *
 * Pure and stateless apart from the ledgers it hands out. The caller makes the `storage.set` / `storage.update`
 * call itself, with its own literal key, so `sync-ownership-coverage.test.js` can read the key from the source.
 *
 * ```js
 * const owed = createOwedEdits();
 * owed.note(hrid, wanted);
 * const save = owed.take({ shape: 'array', whole: list, apply: (held, edits) => foldWantedList(held, edits) });
 * await storage.setJSON(KEY, list, 'settings', true, { fold: save.fold, onLanded: save.onLanded, retry: true });
 * ```
 *
 * `retry` is what sends a refused write again with no further edit: storage queues it, and stands it down when
 * anyone else wrote the record since, leaving the edit owed here for the next save.
 */

/**
 * @typedef {Object} OwedSave
 * @property {(stored: *) => *} fold - Hand to `storage.set(..., { fold })`, or call from a `storage.update` mutate
 * @property {Map<string, *>} edits - The owed edits this write carries, id → change, oldest first
 * @property {() => void} onLanded - Hand to the same `storage.set` / `storage.update`; its edits stop being owed
 */

/**
 * A stored value as the shape the caller folds into, or null when it is not that shape. A JSON string (the form
 * some records are stored in) is parsed first.
 * @param {*} stored - What the store holds
 * @param {'array'|'object'} shape - The shape wanted; an object is a plain map, never an array
 * @returns {Array|Object|null} The value, or null when missing, malformed or another shape
 */
export function readStoredShape(stored, shape) {
    let held = stored;
    if (typeof held === 'string') {
        try {
            held = JSON.parse(held);
        } catch {
            return null;
        }
    }
    if (shape === 'array') return Array.isArray(held) ? held : null;
    return held && typeof held === 'object' && !Array.isArray(held) ? held : null;
}

/**
 * Fold wanted/unwanted changes into a stored list of strings: each id is added when wanted and dropped otherwise.
 * @param {Array<string>} held - The stored list
 * @param {Map<string, boolean>} edits - id → whether the list should hold it
 * @returns {Array<string>} The folded list, stored order first, then additions oldest first
 */
export function foldWantedList(held, edits) {
    const next = new Set(held);
    for (const [id, wanted] of edits) {
        if (wanted) next.add(id);
        else next.delete(id);
    }
    return [...next];
}

/**
 * A ledger of one record's owed edits.
 * @returns {{
 *   note: (id: string, change: *) => () => void,
 *   get: (id: string) => *,
 *   has: (id: string) => boolean,
 *   size: number,
 *   entries: () => Array<[string, *]>,
 *   clear: () => void,
 *   take: (options: {shape: 'array'|'object', whole: *, apply: (held: Array|Object, edits: Map<string, *>) => *}) => OwedSave
 * }}
 */
export function createOwedEdits() {
    /**
     * id → `{change, number}`; the wrapper is what a landing write is compared against, so a newer edit to the same
     * id survives
     */
    const owed = new Map();
    /** Edits are numbered as they are noted; id → the newest one known to have landed */
    const newestLanded = new Map();
    let lastNumber = 0;
    const land = (id, entry) => {
        if (entry.number > (newestLanded.get(id) || 0)) newestLanded.set(id, entry.number);
        if (owed.get(id) === entry) owed.delete(id);
    };
    return {
        /**
         * Note an edit, replacing any older one to the same id. Newest last.
         * @param {string} id - What was edited (a key, a row, a loadout)
         * @param {*} change - What this tab wants there; any value, a boolean or null included
         * @returns {() => void} For an edit some other write turns out to have made: call it and it is not owed
         */
        note(id, change) {
            const entry = { change, number: ++lastNumber };
            owed.delete(id);
            owed.set(id, entry);
            return () => land(id, entry);
        },
        /** @param {string} id @returns {*} The owed change, undefined when none */
        get(id) {
            return owed.get(id)?.change;
        },
        /** @param {string} id @returns {boolean} Whether an edit to the id is owed */
        has(id) {
            return owed.has(id);
        },
        get size() {
            return owed.size;
        },
        /** @returns {Array<[string, *]>} Owed edits, oldest first, for re-applying to a list read again */
        entries() {
            return [...owed].map(([id, entry]) => [id, entry.change]);
        },
        /** Forget every owed edit: a scope that was left, or a record that was reset */
        clear() {
            owed.clear();
        },
        /**
         * Take the owed edits as one write. A write made while an earlier one is still in flight carries that one's
         * edits too, since the earlier write may yet fail.
         * @param {Object} [options] - Omit for a plain write of a scalar, which needs no fold
         * @param {'array'|'object'} options.shape - What the stored value must be to fold into
         * @param {*} options.whole - What goes out when the stored value cannot be folded into (missing, malformed,
         *   another shape): this tab's whole copy, never its last edit alone. Read when the fold runs if a function
         * @param {(held: Array|Object, edits: Map<string, *>) => *} options.apply - The folded value from the stored
         *   one and the owed edits (id → change, oldest first); must not mutate `held`
         * @returns {OwedSave}
         */
        take({ shape, whole, apply } = {}) {
            const landing = new Map(owed);
            const edits = new Map([...landing].map(([id, entry]) => [id, entry.change]));
            return {
                edits,
                fold(stored) {
                    const held = readStoredShape(stored, shape);
                    if (!held) return typeof whole === 'function' ? whole() : whole;
                    // An edit that landed since this was taken, or that a newer edit of the same id landed over
                    // (writes waiting for a connection can run out of order), is not applied again: what is
                    // stored is the later choice, perhaps another tab's. One whose newer edit has not landed
                    // still is, since that write may be refused
                    const still = new Map();
                    for (const [id, entry] of landing) {
                        if (entry.number > (newestLanded.get(id) || 0)) still.set(id, entry.change);
                    }
                    return apply(held, still);
                },
                onLanded() {
                    for (const [id, entry] of landing) land(id, entry);
                },
            };
        },
    };
}

/**
 * Ledgers by scope (a character, a storage key), made on first use. A scope that is left keeps its owed edits, so a
 * write refused just before a switch is still owed when the scope returns.
 * @returns {{for: (scope: string) => ReturnType<typeof createOwedEdits>, drop: (scope: string) => void, clear: () => void}}
 */
export function createOwedScopes() {
    const scopes = new Map();
    return {
        for(scope) {
            if (!scopes.has(scope)) scopes.set(scope, createOwedEdits());
            return scopes.get(scope);
        },
        drop(scope) {
            scopes.delete(scope);
        },
        clear() {
            scopes.clear();
        },
    };
}
