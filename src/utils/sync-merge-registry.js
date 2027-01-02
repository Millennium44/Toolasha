/**
 * Which storage keys a sync pull may combine instead of overwrite.
 *
 * Cross-device sync applies a downloaded payload by writing whole storage keys
 * (`utils/full-backup.js#importEverything`). For a setting or a curated list
 * that is exactly right — one side has to win, and the newest copy is the one
 * the user last touched. For a *history* it is a data-loss bug: two devices
 * that both opened treasure chests, both filled market listings, both recorded
 * XP samples each hold entries the other has never seen, and whole-key writes
 * throw one set away at database granularity.
 *
 * Those histories already know how to fold two copies together — they had to,
 * because two tabs on one machine do a slower version of the same thing to
 * each other (see `utils/persisted-record.js`). This registry is how the sync
 * feature reaches those folds without importing them.
 *
 * **Why a registry and not imports.** Sync lives in the `ui` bundle; the
 * merges live in `market`, `combat`, `guild` and friends. A direct import
 * would inline those feature modules into the UI bundle — a second copy of
 * each, with its own module state — which `scripts/check-bundle-sharing.mjs`
 * exists to catch. So this module lives in `utils` (shared by every bundle,
 * one instance), each owning feature calls `registerSyncMerge()` at import
 * time, and sync only ever asks `mergeForKey()`.
 *
 * **Why import-time registration is enough.** Every bundle is loaded before
 * the script finishes booting, and the earliest pull is the staggered startup
 * pull twenty seconds in — so by the time anything asks, every registration
 * has run. A merge that is somehow missing is not a failure: the key simply
 * falls back to the whole-key write it used before.
 *
 * **Direction.** A merge is called `merge(local, incoming)`: this device's
 * copy is the base, the downloaded copy folds on top. Every registered merge
 * follows the codebase's `(base, fresh)` convention, so an entry both sides
 * have resolves to the incoming one — which for an additive history means the
 * same entry twice over, and for a counter means the max (those merges take
 * the larger of each count rather than the later argument). The point is the
 * union, not the precedence.
 *
 * That incoming-wins order is a contract, not a habit: an upload folds with
 * either side as the incoming one — the gist, or this device when only this
 * device moved — and relies on the second argument taking what the fold
 * cannot combine. A merge must never swap its arguments to change who wins.
 * A record whose PULL must keep this device's copy on a tie declares
 * `localWinsOnPull` instead, and the pull alone folds through `mergeForPull`.
 *
 * **A fold context goes only to a merge that asked for it.** A merge is a plain
 * two-argument fold, and often a function its owner also calls directly, with a
 * third argument that means something else: `mergeBoards` and
 * `mergeAverageBaselines` take a clock there. Handed the context as that clock,
 * the first stamped every board in the gist `NaN` and the second lost its
 * future-stamp guard. So `merge` is called with two arguments unless the
 * registration says `wantsContext`. A registration's own `pull` exists only for
 * the sync to call, and always takes the context it is given.
 */

/**
 * @typedef {(local: *, incoming: *, context?: {forUpload?: boolean, download?: Object<string, *>, key?: string,
 *   sides?: [Object<string, *>, Object<string, *>]}) => *} SyncMerge
 * `context.key` is the key being folded, and `context.sides` what each side holds in its store, for a merge that must
 * read other keys beside it (a record's deletions): this device's first, then the gist's or the download's; the older
 * revision first when two are folded. The order does not follow the arguments, which an upload may turn round. On a
 * pull this device's side holds only the keys the registration names as `companions`. Every fold the sync makes
 * hands them, so a merge answers alike when building an upload and when asked whether one is needed.
 * `context.download`, handed to a registration's own `pull` (see `foldPull`), is every key the download
 * holds in the record's store, as it came. A merged upload hands it too, beside `forUpload`, to a merge that
 * asked for the context: the gist's keys in that store.
 * `context.cleanGist` is set beside it when every device writing the gist runs a build whose uploads keep out what a
 * fold takes out of it (`sync-devices.js` `gistCleanable`). Without it a fold must leave the gist's own entries in: a
 * device on an older build would put them back, and the two would upload to each other for ever.
 * `context.forUpload` is set when the fold builds an automatic upload rather
 * than a local apply. A merge that caps or prunes by this device's live
 * settings must keep everything then — the gist is every device's copy, and
 * one device's retention choice is not the others'. Such a merge declares
 * `wantsContext`, and it reaches no other merge. A cap that is the same on every
 * device of one build folds identically, but during a rollout devices on different builds have different
 * constants, so a cap must never remove what only a newer build keeps: prefer none, or ask.
 */

/**
 * @typedef {Object} SyncMergeRegistration
 * @property {string} store - Object store the key lives in
 * @property {(key: string) => boolean} match - Whether this registration owns a key
 * @property {SyncMerge} merge - Folds the incoming value onto the local one; ties go to `incoming`
 * @property {SyncMerge} mergeForPull - The fold a pull applies: the registration's own `pull` fold when it
 *   has one; else `merge`, or with `localWinsOnPull` the same fold with this device's copy as the side that
 *   wins ties
 * @property {SyncMerge} foldPull - What a pull calls, with a context: the context reaches the registration's own
 *   `pull` and nothing else. A plain `merge` takes exactly `(local, incoming)` on a pull, because its third
 *   parameter means something of its own (the leaderboard cache's is `now`)
 * @property {string} label - For logging and for the apply summary
 * @property {boolean} capsLocally - This device keeps the history shorter by its own setting, so a push
 *   that replaces the gist can cut entries the gist holds. Only such a registration can report a trim
 * @property {boolean} liveSafe - The record's readers and writers re-read storage and fold it under what they
 *   hold, so a pulled copy is adopted without a reload and the write latch leaves its keys open
 * @property {((key: string) => boolean)|null} livePullSafe - Whether a pull may write this key now without latching it,
 *   for a record only some of whose keys a page holds in memory (see `registerSyncMerge`)
 * @property {((local: *, folded: *) => boolean)|null} sameAs - Whether a fold that differs from the local copy
 *   in text changes nothing the player holds (see `registerSyncMerge`)
 * @property {((key: string) => Array<string>)|null} companions - The other keys of the store a fold of this key reads
 *   on both sides (`context.sides`)
 * @property {((key: string, value: *) => Record<string, *>|null)|null} split - For a retired key whose
 *   owner moves its entries into other keys on first read: the keys and values it would move them into
 */

/** @type {Array<SyncMergeRegistration>} */
const registrations = [];

/**
 * A matcher for a per-character (or per-guild, or per-name) storage key.
 *
 * `character-key.js` builds `${base}_${characterId}`, and the pre-scoping
 * value lived at the bare `base` — which is still there on accounts that
 * never triggered the one-time adoption, and is still worth merging.
 * @param {string} base - The unscoped key
 * @returns {(key: string) => boolean} Matcher
 */
export function scopedKeyMatcher(base) {
    const prefix = `${base}_`;
    return (key) => key === base || key.startsWith(prefix);
}

/**
 * Declare that a storage key can be merged rather than overwritten on a pull.
 *
 * Exactly one of `key`, `base`, `prefix` or `match` says which keys are meant:
 *
 * - `key` — one exact key (a global record such as `playerXP`)
 * - `base` — a scoped base, matching `base` and `base_<id>` alike
 * - `prefix` — a raw `startsWith` test, for keys with a freer shape
 * - `match` — anything else, as a predicate
 *
 * @param {Object} options - The registration
 * @param {string} options.store - Object store name, as passed to `storage.set`
 * @param {string} [options.key] - Exact key
 * @param {string} [options.base] - Scoped key base
 * @param {string} [options.prefix] - Raw key prefix
 * @param {(key: string) => boolean} [options.match] - Key predicate
 * @param {SyncMerge} options.merge - `(local, incoming) => merged`, ties to `incoming`
 * @param {boolean} [options.wantsContext] - `merge` reads the fold context as its third argument (it trims by
 *   this device's settings and must not when `forUpload`). Without this it is called with two arguments only, so
 *   a merge that takes something else third, such as a clock, keeps its own default. Forgetting it on a merge that
 *   reads `forUpload` is the worse mistake: the upload trims the gist. `capsLocally` implies it, since a cap that
 *   cannot see `forUpload` is that mistake. `sync-merge-context.coverage.test.js` checks every registration both ways
 * @param {boolean} [options.localWinsOnPull] - A pull keeps this device's copy where the fold ties
 *   (`mergeForPull` folds with the arguments turned round); uploads still use `merge`
 * @param {SyncMerge} [options.pull] - The fold a pull applies, when it must differ from `merge`: a record
 *   this device compacts or prunes as it records, whose union with the gist would hand back what it dropped.
 *   Called `(local, incoming)` like `merge`; takes precedence over `localWinsOnPull`
 * @param {string} [options.label] - Name for logs and the apply summary
 * @param {boolean} [options.capsLocally] - The fold caps the history by a setting of this device (and keeps
 *   everything for `forUpload`). Opt-in: only a flagged registration can make a pressed Push warn about a trim
 * @param {boolean} [options.liveSafe] - Every reader and writer of the record re-reads storage and folds it under
 *   what it holds in memory (a persisted record with the same `merge`), so a pull may replace the stored copy
 *   under a running page: the keys are not latched and the pull asks for no reload on their account. Opt-in,
 *   and only for a record whose in-memory copy is never written back over storage unfolded
 * @param {(key: string) => boolean} [options.livePullSafe] - Asked per key as a pull writes it, and again once it has
 *   landed: whether this page holds nothing of that key (another character's record) and every later write of it folds
 *   what is stored, so it needs no latch and no reload. Only a pull asks; a backup restore and a repair are rollbacks
 *   and latch the key whatever this says
 * @param {(key: string, value: *) => Record<string, *>|null} [options.split] - A retired key its owner migrates
 *   into other keys and then deletes: given the key and a value, the keys (each owned by a registered merge) and
 *   values the migration would write, or null when it cannot say. Sync then carries those instead of the retired
 *   key wherever this device does not hold it, so a pull does not write back a key the next read deletes again
 * @param {(key: string) => Array<string>} [options.companions] - The keys of the same store a fold of `key` has to read
 *   on both sides, as `context.sides`. A pull reads this device's copies first, and holds the key back when one cannot
 *   be read
 * @param {(local: *, folded: *) => boolean} [options.sameAs] - Whether a pull's fold of this record changes
 *   nothing a player holds, though its text differs from the local copy (defaults and empty fields the fold adds,
 *   view state it takes from the download). A pull whose fold is the same leaves the key out of the write, so it
 *   neither latches it nor asks for a reload. Judge conservatively: a wrong "same" drops news, a wrong
 *   "different" costs a reload prompt
 * @returns {() => void} Unregister, mostly for tests
 */
export function registerSyncMerge({
    store,
    key,
    base,
    prefix,
    match,
    merge,
    wantsContext = false,
    localWinsOnPull = false,
    pull,
    label,
    capsLocally = false,
    liveSafe = false,
    livePullSafe,
    split,
    sameAs,
    companions,
}) {
    if (!store) throw new Error('[SyncMergeRegistry] registerSyncMerge needs a store');
    if (typeof merge !== 'function') throw new Error('[SyncMergeRegistry] registerSyncMerge needs a merge()');

    let matcher = match;
    if (!matcher && typeof key === 'string') matcher = (candidate) => candidate === key;
    if (!matcher && typeof base === 'string') matcher = scopedKeyMatcher(base);
    if (!matcher && typeof prefix === 'string') matcher = (candidate) => candidate.startsWith(prefix);
    if (typeof matcher !== 'function') {
        throw new Error('[SyncMergeRegistry] registerSyncMerge needs one of key, base, prefix or match');
    }

    // What was claimed, not just what it was called. Two claims can share a
    // label without being the same claim — `base: 'rec'` and `prefix: 'rec'`
    // both default their label to 'rec', and two match-only claims on one
    // store both default to the store name — and deduping on the label alone
    // would silently drop the second one (and hand its caller a remover that
    // deletes the *first*). The signature mirrors the matcher priority above;
    // a bare `match` is identified by its source, which is identical across
    // bundle copies of one module and different for genuinely different code.
    let claim;
    if (typeof match === 'function') claim = `match:${String(match)}`;
    else if (typeof key === 'string') claim = `key:${key}`;
    else if (typeof base === 'string') claim = `base:${base}`;
    else claim = `prefix:${prefix}`;

    // One function for both fields when a pull folds the way `merge` does: the sync reads that sameness to
    // decide whether this device's side may take the ties (`mergeForPull === merge`)
    const fold = wantsContext === true || capsLocally === true ? merge : (local, incoming) => merge(local, incoming);
    const mergeForPull =
        typeof pull === 'function'
            ? pull
            : localWinsOnPull
              ? (local, incoming, context) => fold(incoming, local, context)
              : fold;

    const registration = {
        store,
        match: matcher,
        merge: fold,
        mergeForPull,
        foldPull: typeof pull === 'function' ? pull : (local, incoming) => mergeForPull(local, incoming),
        label: label || key || base || prefix || store,
        capsLocally: capsLocally === true,
        liveSafe: liveSafe === true,
        livePullSafe: typeof livePullSafe === 'function' ? livePullSafe : null,
        split: typeof split === 'function' ? split : null,
        sameAs: typeof sameAs === 'function' ? sameAs : null,
        companions: typeof companions === 'function' ? companions : null,
        claim,
    };

    // The packaged build carries some registering modules in more than one
    // bundle, and each copy makes this exact call with the same claim. This
    // registry is shared, so the second registration is a duplicate: first-wins
    // makes it harmless, but every matching key would trip the overlap report
    // below and drown it in false positives. Same store + same label + same
    // claim is the same registration — hand back a remover for the copy that
    // already stands.
    const existing = registrations.find(
        (r) => r.store === registration.store && r.label === registration.label && r.claim === registration.claim
    );
    if (existing) {
        return () => {
            const index = registrations.indexOf(existing);
            if (index !== -1) registrations.splice(index, 1);
        };
    }

    registrations.push(registration);

    return () => {
        const index = registrations.indexOf(registration);
        if (index !== -1) registrations.splice(index, 1);
    };
}

/** Overlaps already reported, so one bad pair does not log per key */
const reportedOverlaps = new Set();

/**
 * The merge for one storage key, if it has one.
 *
 * **The contract is that matchers do not overlap.** First registration wins,
 * and registration order is import order — which is bundle order, decided by
 * the build rather than by anything a feature controls. So two registrations
 * that both match a key do not resolve to "the narrow one" or "the specific
 * one"; they resolve to whichever bundle happened to load first, and that can
 * change when a module moves. A key must be owned by exactly one registration.
 *
 * An overlap is a bug in the registrations, not a case to handle, so it is
 * reported rather than resolved — once per pair of labels, since a payload has
 * thousands of keys and the same pair would otherwise fill the console.
 *
 * @param {string} store - Object store name
 * @param {string} key - Storage key
 * @returns {SyncMergeRegistration|null} The registration, or null for a key that must be written whole
 */
export function mergeForKey(store, key) {
    if (!store || typeof key !== 'string') return null;

    let found = null;
    for (const registration of registrations) {
        if (registration.store !== store) continue;
        try {
            if (!registration.match(key)) continue;
        } catch (error) {
            console.error(`[SyncMergeRegistry] Matcher for ${registration.label} threw:`, error);
            continue;
        }

        if (!found) {
            found = registration;
            continue;
        }

        const pair = `${store}|${found.label}|${registration.label}`;
        if (!reportedOverlaps.has(pair)) {
            reportedOverlaps.add(pair);
            console.warn(
                `[SyncMergeRegistry] "${found.label}" and "${registration.label}" both claim ${store}/${key}. ` +
                    'Matchers must not overlap — which one wins is bundle import order, not intent.'
            );
        }
        break;
    }
    return found;
}

/**
 * Whether a key's registered merge declared it live-safe (see `registerSyncMerge`'s `liveSafe`).
 * @param {string} store - Object store name
 * @param {string} key - Storage key
 * @returns {boolean} True when a pull may replace the key under a running page without a reload
 */
export function isLiveSafeKey(store, key) {
    return mergeForKey(store, key)?.liveSafe === true;
}

/**
 * Whether a settings-store key is one of the settings maps or their change stamps: `script_settingsMap`,
 * `script_settingsMap_<characterId>`, `script_settingsMap_shared` and `settings_changedAt_<map key>`.
 * @param {string} store - Object store name
 * @param {string} key - Storage key
 * @returns {boolean} True for a settings map or its stamps
 */
function isSettingsMapKey(store, key) {
    return store === 'settings' && (key.startsWith('script_settingsMap') || key.startsWith('settings_changedAt_'));
}

/**
 * Whether a sync PULL may replace a key under a running page without latching it: a registered `liveSafe`
 * record, a key its registration answers for (`livePullSafe`), a key no page holds ({@link registerPullUnheld}), or
 * a settings map or its stamps.
 *
 * The settings maps have no registered merge (a pull folds them per setting before any registry lookup, in
 * `foldSettingsMap`), so they cannot be `liveSafe` registrations. They are safe for a pull anyway: every save
 * of one is a read-modify-write that takes the stored map as its base and writes only the ids the caller
 * changed (`settingsStorage.saveSettings` with a dirty list), and the stamps are re-read in the same
 * transaction, so nothing written later puts the pre-pull memory back. `config` re-reads the map when the pull
 * is announced (`settings-pull-adopt.js`). Only a pull asks: a backup restore and a repair are rollbacks, and
 * keep latching these keys (`isLiveSafeKey`).
 * @param {string} store - Object store name
 * @param {string} key - Storage key
 * @returns {boolean} True when a pull may write the key without latching it
 */
export function isLivePullSafeKey(store, key) {
    if (isLiveSafeKey(store, key) || isSettingsMapKey(store, key)) return true;
    if (typeof key === 'string' && unheldRules.some((rule) => rule.store === store && rule.unheld(key))) return true;
    return mergeForKey(store, key)?.livePullSafe?.(key) === true;
}

/** @type {Array<{store: string, unheld: (key: string) => boolean}>} */
const unheldRules = [];

/**
 * Name keys with no merge of their own that the running page does not hold. A pull still writes them whole by its
 * usual rule; it only stops latching them, which is what asks the player to reload. Asked for each key as a pull
 * writes it and again once it has landed, so the rule answers for the moment it is asked.
 * @param {string} store - Object store name
 * @param {(key: string) => boolean} unheld - Whether nothing in memory was read from this key or will write it
 * @returns {() => void} Take the rule back
 */
export function registerPullUnheld(store, unheld) {
    const rule = { store, unheld };
    unheldRules.push(rule);
    return () => {
        const index = unheldRules.indexOf(rule);
        if (index !== -1) unheldRules.splice(index, 1);
    };
}

/** @type {Set<(written: Record<string, Array<string>>, deleted?: Record<string, Array<string>>) => (void|Promise<void>)>} */
const pullListeners = new Set();

/**
 * Be told when a sync pull has written keys, after it has landed.
 *
 * A `liveSafe` record is adopted under a running page without a reload, which
 * leaves the page's in-memory copy of it behind the stored one. Its owner
 * subscribes here to read what the pull brought. The listener is handed the
 * keys the pull wrote, by store, and (second argument) the keys its retention
 * rule deleted, by store, and decides for itself whether any are its own. It runs after the pull's writes (and any retention deletes) are done,
 * must not throw, and is not awaited.
 * @param {(written: Record<string, Array<string>>, deleted?: Record<string, Array<string>>) => (void|Promise<void>)} listener - Called per pull
 * @returns {() => void} Unsubscribe
 */
export function onSyncPullApplied(listener) {
    pullListeners.add(listener);
    return () => pullListeners.delete(listener);
}

/**
 * Tell the subscribers a pull has landed. Called by the sync once per applied pull.
 * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
 * @param {Record<string, Array<string>>} [deleted] - The keys the pull's retention rule deleted, by store
 * @returns {void}
 */
export function announceSyncPullApplied(written, deleted = {}) {
    for (const listener of [...pullListeners]) {
        // Fire and forget: one listener's failure must not hold up or break the others
        runPullListener(listener, written || {}, deleted || {});
    }
}

/**
 * Run one pull listener, isolating a throw or a rejection.
 * @param {Function} listener - The subscriber
 * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
 * @param {Record<string, Array<string>>} deleted - The keys the pull deleted, by store
 * @returns {Promise<void>}
 */
async function runPullListener(listener, written, deleted) {
    try {
        await listener(written, deleted);
    } catch (error) {
        console.error('[SyncMergeRegistry] A pull listener failed:', error);
    }
}

/**
 * Every registration, for diagnostics and for the settings panel's "what does
 * a pull combine?" answer.
 * @returns {Array<{store: string, label: string}>} Registered merges
 */
export function listSyncMerges() {
    return registrations.map(({ store, label }) => ({ store, label }));
}

/**
 * @typedef {Object} SyncRetention
 * @property {string} store - Object store the keys live in
 * @property {string} prefix - Raw key prefix the rule owns
 * @property {(key: string) => {group: string, order: number, end?: number, floor?: number}|null} parse - Which
 *   window a key belongs to and where it sorts in it (larger is newer); null for a key the rule does not judge.
 *   `end` is the latest moment the key can hold, when that is later than `order` (a month key's last day);
 *   defaults to `order`. A key that answers with a `floor` is a floor marker rather than data (see `floorMarkers`)
 * @property {number} [keep] - How many of the newest keys each window keeps
 * @property {boolean} [floorMarkers] - The owner records its cut as a marker key: a key whose `parse` gives a
 *   `floor`. A window's data keys whose `end` is before its highest marker's floor are dropped, and so is every
 *   marker below that highest one
 * @property {{floor: (newestEnd: number, newestStart: number) => number}} [maxAge] - Keys whose `end` is before
 *   `floor(newestEnd, newestStart)` are dropped: the newest `end` in the key's window, and the newest `start` (the
 *   earliest row a key could hold; `end` when `parse` gives none)
 * @property {SyncRetentionIndex} [index] - The window is a list the owner keeps in a key of its own; see
 *   `registerSyncRetention`
 * @property {string|null} [id] - Tells apart two rules on one store and prefix
 * @property {boolean} [displaces] - False when a pull must never delete a local key for this rule's `supersededBy`
 */

/**
 * @typedef {Object} SyncRetentionIndex
 * @property {(group: string) => string} key - The key, in the same store, holding a window's list
 * @property {(value: *) => Array<string>|null} ids - The ids that list names; null when the value is not a list
 *   the rule can read
 */

/** @type {Array<SyncRetention>} */
const retentions = [];

/**
 * Declare that a family of keys is kept to a rolling window by its owner, so
 * sync must neither upload nor write back a key that falls outside it.
 *
 * A key this device deleted by retention is simply absent from its payload,
 * and absence is not a deletion to sync: the upload merge keeps every key only
 * the gist holds, and a pull writes every key this device lacks. So a pruned
 * key never left the gist, came back on every pull, was pruned again by its
 * owner, and the next pull brought it back once more — a "Reload now" after
 * every exchange. A retention rule is the owner's own window, applied by sync
 * to both sides' keys together: a key outside it is dropped from the upload
 * and from the download, so it leaves the gist at the next merged push and is
 * never written here again.
 *
 * Window membership is decided over the union of the two sides' keys, so a
 * device that has the newer keys pushes the other side's older ones out
 * rather than keeping both.
 *
 * A rule is a count (`keep`), an age (`maxAge`), a floor marker (`floorMarkers`), or any of them together. A
 * marker is for an owner whose cut cannot be read off the keys at all — a cap on the number of entries across
 * every key of a window, say — and so writes the cut down as a key of its own, the cut in the key's name: the
 * only thing a rule is ever shown is key names. The highest marker of a window wins, since a cut only ever moves
 * forward, and the markers it supersedes go with the keys they cut.
 *
 * An age rule is for an owner that prunes by date, not
 * by count: it keeps a row for a number of days whether it has written one a day or one a week, so a count of
 * keys cannot say what it keeps. The owner supplies the cut itself, given the newest key in the window, so it
 * can be the owner's own clock-based cut capped by that newest key: a device that has been idle (or whose clock
 * is ahead) then keeps more than the owner's own pruning would, never less, and a rule only deletes what its
 * owner would delete anyway.
 *
 * @param {Object} options - The rule
 * @param {string} options.store - Object store name
 * @param {string} options.prefix - Raw key prefix
 * @param {(key: string) => {group: string, order: number, end?: number, floor?: number}|null} options.parse -
 *   Window, order and latest moment of a key; or, for a floor marker, its window and `floor`
 * @param {number} [options.keep] - Newest keys kept per window
 * @param {{floor: (newestEnd: number, newestStart: number) => number}} [options.maxAge] - The age cut, in the units
 *   `parse` returns
 * @param {boolean} [options.floorMarkers] - The owner writes its cut as marker keys (see above)
 * @param {SyncRetentionIndex} [options.index] - The owner lists what it keeps in an index key per window, and a
 *   key that list does not name is outside the window. `parse` then answers `{group, id}`. Unlike the other rules
 *   this one reads a value, so it is only applied where the caller passes `valueOf` to {@link retentionDrops}, and a
 *   window whose index is absent or unreadable drops nothing
 * @param {(key: string) => boolean} [options.keepLocal] - Keys this device holds that a pull must never delete
 *   as displaced, though the rule drops them from a download and an upload: the owner still has to read them
 *   (the pre-split networth array, which its loader migrates and then deletes itself)
 * @param {(key: string, value: *, keys: string[], valueOf: (key: string) => *) => boolean} [options.supersededBy] -
 *   A key whose own value says the other keys in play make it redundant (the pre-split networth array, once every
 *   entry has a snapshot key). Reads a value, so it is only applied where the caller passes `valueOf` to
 *   {@link retentionDrops}; a key with no value to read is never dropped by it. The fourth argument reads any other
 *   key's value in force (a chunked history's deletions key beside its records)
 * @param {string} [options.id] - Names the rule, so a second rule can own the same store and prefix (a chunked
 *   history's fully deleted chunks beside an owner's own window). Rules are told apart by store, prefix and id
 * @param {boolean} [options.displaces=true] - False: what this rule's `supersededBy` drops leaves the download and
 *   the upload, but a pull never deletes this device's own copy for it. For a rule whose owner removes its local
 *   copy itself, judged against what only this device holds (its own restore marks)
 * @returns {() => void} Unregister, mostly for tests
 */
export function registerSyncRetention({
    store,
    prefix,
    parse,
    keep,
    maxAge,
    floorMarkers = false,
    index,
    keepLocal,
    supersededBy,
    id,
    displaces = true,
}) {
    if (!store || typeof prefix !== 'string' || !prefix) {
        throw new Error('[SyncMergeRegistry] registerSyncRetention needs a store and a prefix');
    }
    if (typeof parse !== 'function') throw new Error('[SyncMergeRegistry] registerSyncRetention needs a parse()');
    const hasAge = Boolean(maxAge) && typeof maxAge.floor === 'function';
    if (keep !== undefined && (!Number.isInteger(keep) || keep < 1)) {
        throw new Error('[SyncMergeRegistry] registerSyncRetention needs a positive keep');
    }
    const hasIndex = Boolean(index) && typeof index.key === 'function' && typeof index.ids === 'function';
    if (index !== undefined && !hasIndex) {
        throw new Error('[SyncMergeRegistry] registerSyncRetention needs an index with key() and ids()');
    }
    if (keep === undefined && !hasAge && floorMarkers !== true && !hasIndex && typeof supersededBy !== 'function') {
        throw new Error('[SyncMergeRegistry] registerSyncRetention needs a keep, a maxAge, floorMarkers or an index');
    }
    // One rule per store and prefix: a bundle copy of the owning module makes
    // the same call again, and the first stands
    const ruleId = typeof id === 'string' && id ? id : null;
    const existing = retentions.find(
        (rule) => rule.store === store && rule.prefix === prefix && (rule.id ?? null) === ruleId
    );
    const rule = existing || {
        store,
        prefix,
        parse,
        keep,
        maxAge: hasAge ? maxAge : undefined,
        floorMarkers: floorMarkers === true,
        index: hasIndex ? index : undefined,
        keepLocal: typeof keepLocal === 'function' ? keepLocal : undefined,
        supersededBy: typeof supersededBy === 'function' ? supersededBy : undefined,
        id: ruleId,
        displaces: displaces !== false,
    };
    if (!existing) retentions.push(rule);
    return () => {
        const index = retentions.indexOf(rule);
        if (index !== -1) retentions.splice(index, 1);
    };
}

/**
 * Whether a retention rule keeps this local key out of a pull's displaced deletes (see `keepLocal`)
 * @param {string} store - Object store name
 * @param {string} key - Raw key
 * @returns {boolean} True if a pull must leave the local copy alone
 */
export function retentionKeepsLocal(store, key) {
    return retentions.some((rule) => {
        if (rule.store !== store || !rule.keepLocal || typeof key !== 'string' || !key.startsWith(rule.prefix)) {
            return false;
        }
        try {
            return rule.keepLocal(key) === true;
        } catch (error) {
            console.error(`[SyncMergeRegistry] keepLocal for ${rule.prefix} threw:`, error);
            return false;
        }
    });
}

/**
 * The keys of one store that a retention rule puts outside its window, judged
 * over every key given — pass both sides' keys together.
 *
 * Keys no rule owns, and keys a rule's `parse` declines, are never dropped.
 *
 * An index rule is judged only when `valueOf` is given, since it reads the
 * window's index value: each key whose id that index does not name is dropped,
 * and a window whose index `valueOf` cannot answer (absent, or not a list the
 * rule reads) drops nothing. Which side's index is the one in force is the
 * caller's to say, through `valueOf`.
 *
 * @param {string} store - Object store name
 * @param {Iterable<string>} keys - Every key in play (this device's and the other side's)
 * @param {(key: string) => *} [valueOf] - The value in force for a key, for index rules
 * @param {{indexOnly?: boolean, supersedeValueOf?: (key: string) => *, displacingOnly?: boolean}} [options] -
 *   `indexOnly` judges the index rules alone; `supersedeValueOf` supplies values for `supersededBy` rules without
 *   switching the index rules on (`valueOf` serves both when it is the only one given); `displacingOnly` leaves out
 *   the `supersededBy` of a rule registered with `displaces: false` (what a pull may delete locally)
 * @returns {Set<string>} The keys to leave out
 */
export function retentionDrops(
    store,
    keys,
    valueOf,
    { indexOnly = false, supersedeValueOf, displacingOnly = false } = {}
) {
    const dropped = new Set();
    const rules = retentions.filter((rule) => rule.store === store);
    if (rules.length === 0) return dropped;
    const keyList = [...new Set(keys)];

    for (const rule of rules) {
        if (rule.index) {
            if (typeof valueOf === 'function') indexDrops(rule, keyList, valueOf, dropped);
            if (rule.keep === undefined && !rule.maxAge && !rule.floorMarkers) continue;
        }
        if (indexOnly) continue;
        const supersedeOf = typeof supersedeValueOf === 'function' ? supersedeValueOf : valueOf;
        if (rule.supersededBy && typeof supersedeOf === 'function' && !(displacingOnly && rule.displaces === false)) {
            for (const key of keyList) {
                if (typeof key !== 'string' || !key.startsWith(rule.prefix)) continue;
                try {
                    const value = supersedeOf(key);
                    if (value !== undefined && rule.supersededBy(key, value, keyList, supersedeOf) === true) {
                        dropped.add(key);
                    }
                } catch (error) {
                    console.error(`[SyncMergeRegistry] supersededBy for ${rule.prefix} threw:`, error);
                }
            }
        }
        /** group → [{key, order}] */
        const groups = new Map();
        /** group → [{key, floor}], the floor markers, judged apart from the data keys */
        const markers = new Map();
        for (const key of keyList) {
            if (typeof key !== 'string' || !key.startsWith(rule.prefix)) continue;
            let parsed = null;
            try {
                parsed = rule.parse(key);
            } catch (error) {
                console.error(`[SyncMergeRegistry] Retention parse for ${rule.prefix} threw:`, error);
            }
            if (!parsed || typeof parsed.group !== 'string') continue;
            if (rule.floorMarkers && parsed.floor !== undefined) {
                if (!Number.isFinite(parsed.floor)) continue;
                if (!markers.has(parsed.group)) markers.set(parsed.group, []);
                markers.get(parsed.group).push({ key, floor: parsed.floor });
                continue;
            }
            if (!Number.isFinite(parsed.order)) continue;
            if (!groups.has(parsed.group)) groups.set(parsed.group, []);
            const end = Number.isFinite(parsed.end) ? parsed.end : parsed.order;
            const start = Number.isFinite(parsed.start) ? parsed.start : end;
            groups.get(parsed.group).push({ key, order: parsed.order, end, start });
        }
        for (const [group, marks] of markers) {
            const floor = Math.max(...marks.map((mark) => mark.floor));
            for (const { key, floor: own } of marks) if (own < floor) dropped.add(key);
            for (const { key, end } of groups.get(group) || []) if (end < floor) dropped.add(key);
        }
        for (const members of groups.values()) {
            if (rule.maxAge) {
                let newest = -Infinity;
                let newestStart = -Infinity;
                for (const { end, start } of members) {
                    newest = Math.max(newest, end);
                    newestStart = Math.max(newestStart, start);
                }
                const floor = rule.maxAge.floor(newest, newestStart);
                for (const { key, end } of members) if (end < floor) dropped.add(key);
            }
            if (rule.keep === undefined || members.length <= rule.keep) continue;
            // Newest first; equal orders by key, so both devices drop the same ones
            members.sort((a, b) => b.order - a.order || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
            for (const { key } of members.slice(rule.keep)) dropped.add(key);
        }
    }
    return dropped;
}

/**
 * An index rule's drops: every key whose id its window's index does not name.
 * @param {SyncRetention} rule - A rule with an `index`
 * @param {Array<string>} keys - Every key in play
 * @param {(key: string) => *} valueOf - The value in force for a key
 * @param {Set<string>} dropped - Added to
 */
function indexDrops(rule, keys, valueOf, dropped) {
    /** group → [{key, id}] */
    const groups = new Map();
    for (const key of keys) {
        if (typeof key !== 'string' || !key.startsWith(rule.prefix)) continue;
        let parsed = null;
        try {
            parsed = rule.parse(key);
        } catch (error) {
            console.error(`[SyncMergeRegistry] Retention parse for ${rule.prefix} threw:`, error);
        }
        if (!parsed || typeof parsed.group !== 'string' || typeof parsed.id !== 'string') continue;
        if (!groups.has(parsed.group)) groups.set(parsed.group, []);
        groups.get(parsed.group).push({ key, id: parsed.id });
    }
    for (const [group, members] of groups) {
        let ids = null;
        try {
            ids = rule.index.ids(valueOf(rule.index.key(group)));
        } catch (error) {
            console.error(`[SyncMergeRegistry] Retention index for ${rule.prefix} threw:`, error);
        }
        // No index, or one that cannot be read: nothing is known to be outside it
        if (!Array.isArray(ids)) continue;
        const named = new Set(ids);
        for (const { key, id } of members) if (!named.has(id)) dropped.add(key);
    }
}

/**
 * Drop every registration. Tests only — the real lifetime is the page's.
 * @returns {void}
 */
export function clearSyncMerges() {
    registrations.length = 0;
    reportedOverlaps.clear();
    retentions.length = 0;
}

export default {
    registerSyncMerge,
    mergeForKey,
    listSyncMerges,
    clearSyncMerges,
    scopedKeyMatcher,
    registerSyncRetention,
    retentionDrops,
};
