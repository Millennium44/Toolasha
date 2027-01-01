/**
 * What gets uploaded, and what must never be.
 *
 * The payload is deliberately the same shape as a full backup
 * (`utils/full-backup.js`) — `{formatVersion, exportedAt, stores}` — so a gist
 * can be downloaded by hand and fed straight into "Restore Backup", and so the
 * restore path is `importEverything()` rather than a second, subtly different
 * importer that has to be kept in step with it.
 *
 * It is built here rather than by calling `exportEverythingJSON()` for one
 * reason: redaction. The GitHub token is a setting, settings live in the
 * `settings` store, and both sync scopes include that store — so an unmodified
 * full backup would upload the token to the very service it authenticates
 * against, where a second device would then download and store it. The token,
 * the handful of settings that describe the machine rather than the account, and
 * the device-local sync bookkeeping are all stripped on the way out.
 *
 * Like the full backup this serializes one store at a time and releases each
 * before reading the next, so peak memory is the finished text plus one store
 * rather than the whole database twice over.
 */

import storage from '../../core/storage.js';
import settingsStorage from '../../core/settings-storage.js';
import { DEVICE_LOCAL_SETTING_IDS } from '../../core/device-local-settings.js';
import {
    isSyncedStore,
    ownsKey,
    partitionOwnedKeys,
    externalKeyRecord,
    learnExternalKeyPrefixes,
    ownershipSnapshot,
} from './sync-ownership.js';
import './pull-unheld-keys.js';
import { ensureExternalKeysLoaded, ensureExternalKeysSaved, KEY_EXTERNAL_KEYS } from './sync-external-keys.js';
import { countRows } from './pull-summary.js';
import { importEverything, stripExcludedKeys, tombstoneCompanionKey } from '../../utils/full-backup.js';
import {
    announceSyncPullApplied,
    mergeForKey,
    retentionDrops,
    retentionKeepsLocal,
} from '../../utils/sync-merge-registry.js';
import { GistError } from './gist-client.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { isTabConfigKey, restampRestoredTabConfig } from '../../utils/restored-tab-config.js';
import { isRestampedRecordKey, restampRestoredRecord } from '../../utils/restored-curated-records.js';
import { syncPhase } from './sync-phase.js';
import { DAMAGED_SYNC_RECORD_NOTICE } from './sync-notices.js';

/** Matches the full-backup format, because that is what this produces */
const FORMAT_VERSION = 1;

/** The store holding settings, and the only store a `settings` scope carries */
const SETTINGS_STORE = 'settings';

/**
 * Setting IDs removed from every payload.
 *
 * The token is a credential for the transport itself; uploading it would put a
 * gist-scoped GitHub credential inside a gist, and pulling would silently plant
 * it on another machine. The passphrase is the key to the payload's own
 * encryption; uploading it — even inside the ciphertext it unlocks — would be
 * circular, and pulling must never overwrite the one thing that made the pull
 * readable.
 */
export const REDACTED_SETTING_IDS = ['sync_token', 'sync_passphrase'];

export { DEVICE_LOCAL_SETTING_IDS };

/**
 * Every setting ID that stays on the machine that wrote it, for whichever of the
 * two reasons above.
 *
 * One list because the handling is identical in both directions — stripped from
 * a payload on the way out, and never taken from one on the way in. Deliberately
 * two lists folded into one rather than one flat list of ids: whoever reads this
 * next must not come away thinking a thread count is a credential, or that a
 * credential is merely inconvenient to share.
 */
const LOCAL_ONLY_SETTING_IDS = [...REDACTED_SETTING_IDS, ...DEVICE_LOCAL_SETTING_IDS];

/**
 * Storage keys removed from every payload.
 *
 * Which gist and how far this device has got with it are facts about the
 * device, not about the account. Syncing them would have each pull overwrite the
 * receiving device's idea of what it had already seen, which is exactly the
 * state conflict detection depends on.
 *
 * `toolasha_local_` is a different kind of never: not bookkeeping that would
 * confuse another device, but data that must not be published at all. The
 * preserved chat history under it
 * (`features/chat/chat-history-persistence.js`) is every tab's markup,
 * whispers and private messages included — stored on disk by the maintainer's
 * explicit choice, and a gist is not disk. Anything else that must stay on the
 * machine that wrote it belongs under this prefix too.
 *
 * Both prefixes are honoured on the way out (`redactSettingsStore`) and on the
 * way in (`applyPayload`), so a payload written by an older build that did not
 * strip them cannot plant one either.
 *
 * `updateCheckState` and `sessionBriefingLastAlive_` are single keys rather than
 * prefixes in the naming-scheme sense — the mechanism matches by `startsWith`,
 * so a literal key matches itself. Both are the same shape as
 * `toolasha_sync_lastSyncedSeq`: a cached
 * answer to "what did this device last see/do", stamped with this device's
 * clock. `updateCheckState` is this device's last update-poll (`checkedAt`,
 * `latestVersion` — see `features/ui/update-check.js`); a pull handing it
 * another device's `checkedAt` would suppress that device's own next check for
 * up to the configured interval. `sessionBriefingLastAlive_` is a per-character
 * prefix for this browser tab's own liveness heartbeat (see
 * `features/briefing/session-briefing.js`), which only means anything compared
 * against this device's clock inside a 60-second window; a foreign timestamp
 * landing in it can misfire that comparison. Neither is a setting a player
 * chose — `updateCheck`/`updateCheckHours` are, and travel normally.
 *
 * `Toolasha_marketAPI_` is the market price cache (`api/marketplace.js`) — the
 * snapshot, its fetch stamp, the order-book patches and the patch migration
 * version. This one is not kept back because it would be *wrong* elsewhere:
 * prices are global, so a copy is as true on the next device as on this one.
 * It is kept back because of what it weighs. The snapshot alone measures around
 * 114 KB, it rides every push and every pull, and the receiving device throws it
 * away and refetches within fifteen minutes (`CACHE_DURATION`) anyway — so the
 * payload pays for a cache that is stale before it lands. The stamp goes with
 * the snapshot because it is only meaningful beside it, and the patches are the
 * same trade at smaller size: this device's own order-book sightings, stamped
 * with this device's clock and purged against this device's last fetch. The
 * migration version is bookkeeping for the patches, and alone it is worse than
 * useless — a higher number arriving from another device would tell this one its
 * patches had already been cleared when they had not.
 *
 * `panelGeometry`, `modalPositions3`, `panelSizeMemory` (divider widths and
 * heights the game wrote after a drag) and the floating widgets' position keys
 * (`bulkSellPanelPosition`, `consumablesBuyWidgetPosition`,
 * `taskRerollWalkPanelPosition`) are where this device's panels and modals
 * were left, in pixels of this device's window. A different screen clamps or
 * misplaces them, and each drag rewrites the key, so carrying them made every
 * pull of another device's drag a change the page could not take without a
 * reload.
 */
export const LOCAL_ONLY_KEY_PREFIXES = [
    'toolasha_sync_',
    'toolasha_local_',
    'updateCheckState',
    'sessionBriefingLastAlive_',
    'Toolasha_marketAPI_',
    // Episodes this machine watched go by. Pulling another device's copy over
    // it would drop however many this one had counted, and a sum would
    // double-count every episode that had already travelled — so it stays put
    'stunPersistenceTally',
    // Intervals this machine timed off its own network. Another device's
    // arrival times are not this one's, so pulling or summing them would blend
    // two rulers into one figure that belongs to neither
    'waveGapTally',
    // Periods this machine timed off its own network, on the same reasoning:
    // another device's arrival times are not this one's
    'tickPeriodTally',
    // A dungeon run in progress, rewritten every battle. Another device's
    // mid-run record is not a run this one is in; resuming a run across
    // devices is given up so it neither travels nor wakes a push each battle
    'dungeonTracker_inProgressRun',
    // What this device's settings carry-over could not decide, waiting to be
    // shown once here. Another device's notice is not this one's to show
    'settings_shared_scope_conflicts',
    // That this device carried its own per-character copies over. Pulled, it would skip another device's
    'settings_shared_scope_v4',
    // A Scroll Planner run in progress, per character. Another device's run is not one this device
    // is stepping through, and a pulled one would put the progress bar up and open an item menu here
    'scrollPlanner_run_',
    // The last talisman line ranking per character and type: a measurement of this device's own gear and
    // prices at one moment, so another device's copy would suggest lines for a build that is not this one
    'talismanLineRanking_',
    // Which setting ids this device's stored map held at its last load, to notice another script rewriting it.
    // Restamped on every load, so another device's copy was news to every pull and could raise a false warning
    'toolasha_settingsFingerprint_',
    // Which characters this device's Queue Monitor and Account panel hide: a choice about this screen
    'hiddenCharacters',
    'panelGeometry',
    'modalPositions3',
    'panelSizeMemory',
    'bulkSellPanelPosition',
    'consumablesBuyWidgetPosition',
    'taskRerollWalkPanelPosition',
    // Which Trials-tab history sections this device has folded: a display preference for the screen in
    // front of it, rewritten whole on each fold, so a pulled copy would reset another device's folds
    'guildTrialSectionFolds',
    // Which enhancing-calculator sub-sections this device has folded: a display preference, like the folds above
    'enhancementCalcFolds',
    // Silenced overbid listings, per character: listing ids are only meaningful on the device that held them
    'overbidPanel_silenced_',
];

/**
 * Whether a key written to a store would travel in a payload at all.
 *
 * The same four filters the build applies, asked of one key: the store is one
 * the sync carries, the key is Toolasha's (`ownsKey`), the backup filter does
 * not strip it (`stripExcludedKeys`), and in `settings` it is not local-only.
 * What answers false here can be written as often as it likes without changing
 * a payload — a heartbeat stamped every few seconds, a cache, another script's
 * record — which is what lets the write counter in `sync-dirty.js` ignore it.
 *
 * It errs the safe way: a settings map that would be dropped for being
 * unreadable, or whose only change is a device-local setting inside it, still
 * answers true.
 *
 * @param {string} storeName - Object store the key was written to
 * @param {string} key - Storage key
 * @param {Function} [owns] - Ownership to judge by (`ownsKey`, or a build's snapshot of it)
 * @returns {boolean} True when the key can change a payload
 */
export function payloadCarriesKey(storeName, key, owns = ownsKey) {
    if (!isSyncedStore(storeName) || !owns(storeName, key)) return false;
    const name = String(key);
    if (!(name in (stripExcludedKeys(storeName, { [name]: true }) || {}))) return false;
    return !(storeName === SETTINGS_STORE && LOCAL_ONLY_KEY_PREFIXES.some((prefix) => name.startsWith(prefix)));
}

/**
 * Where each settings map's per-setting change stamps live:
 * `settings_changedAt_<map key>`, a `{settingId: {at, seq}}` record written by
 * `core/settings-storage.js` whenever a setting is changed on this device. The
 * literal is duplicated there (core cannot import a feature) and pinned by a
 * test on each side.
 *
 * A key of its own, not a field inside the map, for the older builds: they
 * read the map entry by entry and would carry an unknown field around in
 * whatever way their save path happens to, while a key they do not own is
 * simply dropped from a payload they pull and never sent in one they push.
 */
export const SETTING_STAMPS_PREFIX = 'settings_changedAt_';

/**
 * A stamps record as an object, whatever form it was stored in.
 * @param {*} value - Stored value
 * @returns {Record<string, {at: number, seq: number|null}>|null} A copy, or null when unreadable
 */
function readStamps(value) {
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { ...parsed };
}

/**
 * One stamp, or null when it is not one.
 * @param {*} stamp - `{at, seq}` as stored
 * @returns {{at: number, seq: number|null}|null} The stamp
 */
function readStamp(stamp) {
    if (!stamp || typeof stamp !== 'object' || !Number.isFinite(stamp.at)) return null;
    return { at: stamp.at, seq: Number.isSafeInteger(stamp.seq) && stamp.seq >= 0 ? stamp.seq : null };
}

/**
 * Whether this side's change to one setting beats the other side's.
 *
 * The later change wins, by the wall clock of the device that made it. The
 * sync counter each side had reached breaks an exact tie of clocks and
 * nothing more. A change made over a stamp this device already holds is
 * stamped after it (`settingsStorage._planStamps`), so a change made after
 * pulling a fast clock's stamp still wins. Two changes neither device had seen
 * the other make are left to the clocks: a fast one wins those within its skew.
 *
 * A system stamp (`at: 0`: a migration, a default rewrite, the first-load
 * seed) is older than any change a person made, so it never beats one.
 *
 * A fill stamp (`fill`, a default written without the player touching it) loses to every other kind
 * of value, a pin stamp (`pin`) loses to every real one; see the ranks in the body.
 *
 * A stamp beats no stamp. Every write path of this build stamps what it
 * changes, so an unstamped setting is one nobody has changed since this build
 * arrived, or one an older build wrote. The second case is the risk: a change
 * made later on an older build loses to an earlier change stamped here.
 * With no stamp on either side, or an exact tie, the other side wins — on a
 * pull that is the download, as every pull always has been.
 *
 * @param {*} localStamp - This side's stamp for the setting
 * @param {*} incomingStamp - The other side's stamp for it
 * @returns {boolean} True when this side's value is kept
 */
export function localStampWins(localStamp, incomingStamp) {
    // Three ranks of evidence. A fill (`fill`) is a default this install wrote into a map without the
    // player touching it, so it loses to everything. A pinned previous default (`pin`) is this build's
    // guess for a switch nobody touched: it beats a fill and loses to any real value on the other side,
    // stamped or not (an existing player's deliberate choice may predate stamps). The same rank on both
    // sides falls through to the usual rules.
    const rank = (stamp) => (stamp?.fill ? 0 : stamp?.pin ? 1 : 2);
    const localRank = rank(localStamp);
    const incomingRank = rank(incomingStamp);
    if (localRank !== incomingRank) return localRank > incomingRank;
    const local = readStamp(localStamp);
    const incoming = readStamp(incomingStamp);
    if (!local) return false;
    if (!incoming) return true;
    if (local.at !== incoming.at) return local.at > incoming.at;
    if (local.seq !== null && incoming.seq !== null) return local.seq > incoming.seq;
    return false;
}

/**
 * The payload's `externalKeys` field: the key prefixes other scripts have
 * registered with this sync (see "Keys another script opts in" in
 * `sync-ownership.js`), with the removals that stop a withdrawn prefix being
 * taught back, owners and prefixes sorted. Omitted entirely when nothing was
 * ever registered, so a payload from a device where no other script ever
 * registered is the same text it always was.
 *
 * A top-level field rather than a key in a store: it is not a record to land on
 * disk but a fact about the payload, which every reader learns before it
 * decides what in the payload is carried. `importEverything` and every older
 * build ignore a field they do not know.
 *
 * @returns {string} The field and its trailing comma, or '' when nothing is registered
 */
function externalKeysField(registry = externalKeyRecord()) {
    return Object.keys(registry).length > 0 ? `"externalKeys":${JSON.stringify(registry)},` : '';
}

/**
 * Whether `applyPayload` and `mergeForUpload` would accept this payload: the
 * same refusal ({@link assertApplicable}), asked of the stores this script
 * syncs — the others are dropped before either of them checks.
 * @param {*} payload - Parsed payload
 * @returns {boolean} True when the payload would be applied or merged
 */
function isApplicable(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const stores = payload.stores;
    if (!stores || typeof stores !== 'object' || Array.isArray(stores)) return false;
    const ours = Object.fromEntries(Object.entries(stores).filter(([name]) => isSyncedStore(name)));
    try {
        assertApplicable({ ...payload, stores: ours });
        return true;
    } catch {
        return false;
    }
}

/**
 * Learn the prefixes a payload says other scripts registered, before anything
 * reads ownership off it. Only from a payload this build would apply or merge
 * whole — a damaged or newer-format one is refused there, and a registry it
 * carries is not a fact to take from it either: the pressed Push that learned
 * one would upload this device's keys under it.
 * @param {*} payload - Parsed payload
 * @returns {boolean} Whether the registry changed
 */
function learnPayloadExternalKeys(payload) {
    if (!isApplicable(payload)) return false;
    return learnExternalKeyPrefixes(payload.externalKeys);
}

/**
 * Learn the registry a payload's text carries.
 *
 * For a caller about to act on this device's payload against a download — a
 * pressed Push, a merged upload — that has to know first whether the download
 * named prefixes this device did not, and rebuild its own payload if so. The
 * whole text is parsed and checked, not only the field: a damaged payload with
 * a readable header must teach nothing.
 *
 * @param {string} text - Payload text
 * @returns {boolean} Whether the registry changed
 */
export function learnExternalKeysFromText(text) {
    return runSteps(learnExternalKeysSteps(text));
}

/**
 * {@link learnExternalKeysFromText}, handing the page a frame as it goes. Most payloads name no registry, and
 * those are answered without parsing anything.
 * @param {string} text - Payload text
 * @returns {Promise<boolean>} Whether the registry changed
 */
export function learnExternalKeysFromTextSliced(text) {
    return runStepsSliced(learnExternalKeysSteps(text));
}

/**
 * The body of {@link learnExternalKeysFromText}.
 * @param {string} text - Payload text
 * @returns {Generator<void, boolean>} Steps; returns whether the registry changed
 */
function* learnExternalKeysSteps(text) {
    if (typeof text !== 'string' || !text.includes('"externalKeys"')) return false;
    let payload;
    try {
        payload = yield* parsePayloadSteps(text);
    } catch {
        return false;
    }
    return learnPayloadExternalKeys(payload);
}

/**
 * Refuse to go on when the registry this device holds — including anything a
 * download just taught it — is not saved. A pull that applied keys under a
 * prefix it then forgot on reload, or a push that uploaded them, leaves the
 * next push from this device dropping them and their prefix from the gist.
 * Raised like {@link requireExternalKeys}, so the sync reports it and retries.
 * @returns {Promise<void>}
 * @throws {GistError} With kind 'storage' when the registry could not be saved
 */
export async function assertExternalKeysSaved() {
    if (await ensureExternalKeysSaved()) return;
    throw new GistError(
        'storage',
        'This device could not save the key prefixes other scripts registered, so nothing was synced. Try ' +
            'again; reload the page if it keeps happening.'
    );
}

/**
 * Load this device's remembered registry, or refuse to go on without it.
 *
 * A payload built or applied without it would leave out the other scripts'
 * keys it carries — an upload that erases them from the gist, a pull that
 * drops them from the download. Raised as a GistError so the sync reports it
 * the way it reports any failure it can say something about, and the next
 * sync tries again. See {@link assertExternalKeysSaved} for the other half:
 * what a download taught it must be saved before the sync acts on it.
 *
 * @returns {Promise<void>}
 * @throws {GistError} With kind 'storage' when the record could not be read
 */
async function requireExternalKeys() {
    if (await ensureExternalKeysLoaded()) return;
    if (externalKeysRecordDamaged()) {
        throw new GistError(
            'store-unreadable',
            `This device's record of the key prefixes other scripts registered (${KEY_EXTERNAL_KEYS}) is damaged ` +
                "and cannot be read, so nothing was synced. The gist's copy is untouched. Settings → Diagnostics " +
                'has "Rebuild from the gist", which writes it again from the gist\'s list.',
            // The same once-a-session notice every damaged sync record uses; it stays up until read
            { notice: DAMAGED_SYNC_RECORD_NOTICE, actionable: true }
        );
    }
    throw new GistError(
        'storage',
        "This device's sync records could not be read, so nothing was synced. Try again; reload the page if " +
            'it keeps happening.'
    );
}

/**
 * Whether storage lists the remembered registry as damaged on disk.
 * @returns {boolean} True when its own read failed with `NotReadableError`
 */
function externalKeysRecordDamaged() {
    try {
        return (storage.damagedRecords?.() || []).some(
            (entry) => entry.store === SETTINGS_STORE && entry.key === KEY_EXTERNAL_KEYS
        );
    } catch {
        return false;
    }
}

/**
 * Learn the registry a downloaded gist carries, for rebuilding the damaged remembered copy from it.
 *
 * Unlike {@link learnExternalKeysFromText} this answers whether the gist could be read at all: the rebuild
 * writes nothing unless it has seen the gist's list, because a registry without another script's prefixes,
 * written and then pushed, drops that script's keys from the gist. Nothing enters memory here: `apply()` unions the
 * gist's list with what this page registered, held to the same rules as a pull's (overlap, prefix cap, entry limit),
 * once the caller's other checks have passed.
 * @param {string} text - The gist's payload text
 * @returns {Promise<{ok: boolean, apply?: () => void}>} `ok` when the payload was readable, applicable, and its
 *   registry (or the absence of one) well-formed
 */
export async function learnGistExternalKeys(text) {
    let payload;
    try {
        payload = await parsePayloadSliced(text);
    } catch {
        return { ok: false };
    }
    if (!isApplicable(payload)) return { ok: false };
    const field = payload.externalKeys;
    if (field !== undefined) {
        if (!field || typeof field !== 'object' || Array.isArray(field)) return { ok: false };
    }
    // Entered into memory by the caller once its other checks have passed. Untrusted, as a pull's is: the overlap
    // check, the prefix cap and the entry limit apply
    return {
        ok: true,
        apply: () => {
            if (field) learnExternalKeyPrefixes(field, { notify: false });
        },
    };
}

/**
 * What a downloaded gist holds under one key, decoded the way a pull lands it.
 *
 * For replacing a damaged record with the gist's copy: only that key is taken, and only a key this sync carries.
 * A whole-value or registered-merge key lands as the gist stored it (a pull onto a device holding nothing for the
 * key writes the download's value). A settings map is folded onto no local map, so this device's token and
 * machine-local settings are left out as `applyPayload` leaves them out of a map it has no local value for.
 * @param {string} text - The gist's payload text
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @returns {Promise<{state: 'present', value: *, companions?: Record<string, *>}|{state: 'absent'}|
 *   {state: 'refused', reason: string}>}
 *   The gist's value, that the gist does not hold the key, or why the gist cannot say
 */
export async function readGistRecord(text, storeName, key) {
    let payload;
    try {
        payload = await parsePayloadSliced(text);
    } catch {
        return { state: 'refused', reason: 'gist-unreadable' };
    }
    if (!isApplicable(payload)) return { state: 'refused', reason: 'gist-unreadable' };
    if (!payloadCarriesKey(storeName, key)) return { state: 'refused', reason: 'not-carried' };
    // A stamps record on its own would describe the gist's values, not this device's: a newer local setting would
    // read as older than the gist's and lose the next fold. It is repaired only with its map, as a companion
    if (storeName === SETTINGS_STORE && key.startsWith(SETTING_STAMPS_PREFIX)) {
        return { state: 'refused', reason: 'stamps-only' };
    }
    const entries = payload.stores[storeName];
    // A gist written for a narrower scope has no such store at all: it says nothing about the key, which is
    // not the same as holding no copy of it
    if (!entries) return { state: 'refused', reason: 'store-not-in-gist' };
    if (!Object.hasOwn(entries, key)) return { state: 'absent' };
    const incoming = entries[key];
    if (incoming === undefined || incoming === null) return { state: 'absent' };
    if (mergeForKey(storeName, key)?.split) return { state: 'refused', reason: 'unsupported' };
    if (storeName === SETTINGS_STORE && key.startsWith('script_settingsMap')) {
        // A settings map is always a keyed object (a string holding one is how an older build stored it);
        // anything else would be written over the record as something the settings loader cannot use
        let map = incoming;
        if (typeof map === 'string') {
            try {
                map = JSON.parse(map);
            } catch {
                map = null;
            }
        }
        if (!map || typeof map !== 'object' || Array.isArray(map)) return { state: 'refused', reason: 'unusable' };
        const stampKey = `${SETTING_STAMPS_PREFIX}${key}`;
        const folded = foldSettingsMap(undefined, incoming, null, readStamps(entries[stampKey]), false);
        // The stamps travel with the map, as `applyPayload` writes them: they describe the values kept
        return {
            state: 'present',
            value: folded.value,
            // Empty when the gist has none, as a pull writes it, so stale local stamps do not describe these values
            companions: { [stampKey]: folded.stamps ?? {} },
        };
    }
    return { state: 'present', value: incoming };
}

/**
 * Strip credentials, device-local settings and device-local bookkeeping from a
 * settings-store dump.
 *
 * Returns a new object; the input is not mutated, because it is a live read of
 * the user's storage and quietly editing it would delete their token.
 *
 * @param {Record<string, *>} entries - Raw settings store contents
 * @returns {Record<string, *>} Safe-to-upload copy
 */
export function redactSettingsStore(entries) {
    const safe = {};

    for (const [key, value] of Object.entries(entries || {})) {
        if (LOCAL_ONLY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;

        // A map's change stamps travel with it, minus the stamps of the
        // settings that do not: when the token was last changed is no business
        // of the gist's, and the merge ignores those ids anyway
        if (key.startsWith(SETTING_STAMPS_PREFIX)) {
            const stamps = readStamps(value);
            if (!stamps) continue;
            for (const settingId of LOCAL_ONLY_SETTING_IDS) delete stamps[settingId];
            safe[key] = stamps;
            continue;
        }

        // The settings map is one key whose value is every setting; the token
        // and the thread count are entries inside it, not keys of their own.
        // The account-wide map (`script_settingsMap_shared`) shares the prefix
        // deliberately, so it is cleaned here too.
        if (!key.startsWith('script_settingsMap')) {
            safe[key] = value;
            continue;
        }

        const wasString = typeof value === 'string';
        let map = value;
        if (wasString) {
            try {
                map = JSON.parse(value);
            } catch {
                // An unreadable settings map cannot be proven credential-free.
                // Leave it out of the remote payload rather than risk copying a
                // token or passphrase into the gist.
                continue;
            }
        }

        if (!map || typeof map !== 'object' || Array.isArray(map)) {
            // A settings map is always a keyed object. Anything else cannot be
            // inspected using the setting IDs below and therefore fails closed.
            continue;
        }

        const cleaned = { ...map };
        for (const settingId of LOCAL_ONLY_SETTING_IDS) delete cleaned[settingId];
        safe[key] = wasString ? JSON.stringify(cleaned) : cleaned;
    }

    return safe;
}

// Last "left out" summary logged, so an unchanged one is not repeated per build
let lastLeftOutSummary = null;

/**
 * Read one whole store of this device's, or throw.
 *
 * `storage.getAll` answers `{}` with no connection or a wedged read, and the rows read so far when the
 * transaction aborts, without saying so. Every sync read of a whole store decides something from what is
 * missing: a push built from a short read uploads a cut-down store over the gist's complete copy, and a pull
 * weighed against an empty one reads every local edit as absent and writes the download over it. So a read
 * that did not walk the store to its end stops the push, merge or pull before anything is written or sent;
 * the next sync tries again.
 * @param {string} storeName - Object store name
 * @param {Function} [owns] - Ownership that decides whether a damaged record is carried (a build passes its snapshot)
 * @returns {Promise<Object>} The store's rows, key → value
 * @throws {GistError} With kind 'store-unreadable' when the read was not complete: said once a session by an
 *   automatic sync (see `ONCE_A_SESSION_KINDS`), since a store that stays slow fails every interval the same way
 */
async function readWholeStore(storeName, owns = ownsKey) {
    const read = await storage.getAllChecked(storeName);
    if (read?.ok && read.rows && typeof read.rows === 'object') return read.rows;
    console.warn(`[Sync] The ${storeName} store could not be read whole:`, read?.error || 'unknown error');
    // One record damaged on disk fails every read of the store. Read it key by key: when the only records left
    // out are damaged ones no payload carries (device-local, another script's), the rows are exactly what a whole
    // read would have handed this caller once filtered, so the sync goes on without them. Any other failure, or a
    // damaged record a payload does carry, still stops it: a carried key missing from the read would go up as
    // deleted and be taken off every other device
    // Only for a failure that says a record is damaged: an abort, a timeout or a closed connection stops the sync as
    // it always has, rather than being retried around
    const damageShaped = DAMAGED_READ_ERROR.test(String(read?.error || ''));
    const scan =
        damageShaped && typeof storage.readStoreKeyByKey === 'function'
            ? await storage.readStoreKeyByKey(storeName)
            : null;
    if (scan?.ok && scan.rows && typeof scan.rows === 'object') {
        const damaged = Array.isArray(scan.damaged) ? scan.damaged : [];
        const carried = damaged.filter((key) => damagedRecordPausesSync(storeName, key, owns));
        if (carried.length === 0) {
            noteSkippedDamaged(storeName, damaged);
            return scan.rows;
        }
        console.warn(`[Sync] Damaged record(s) a sync carries, in ${storeName}:`, carried.join(', '));
        throw new GistError(
            'store-unreadable',
            `A saved record on this device (${carried[0]}${carried.length > 1 ? ` and ${carried.length - 1} more` : ''}) ` +
                "is damaged and cannot be read, so nothing was synced: syncing without it could remove it from the gist. The gist's copy " +
                'is untouched. Settings \u2192 Diagnostics names it.'
        );
    }
    throw new GistError(
        'store-unreadable',
        `This device's ${storeName} data could not be read in full, so nothing was synced. Sync tries again ` +
            'later; reload the page if it keeps happening.'
    );
}

/**
 * Whether a damaged record stops a sync's read of its store (true), or may be left out of it (false).
 *
 * Left out only when no payload carries it (`payloadCarriesKey`): device-local records, another script's records,
 * what the backup filter strips. A key-migration record is read from this device's store by a pull even though it
 * never travels, and sync's own bookkeeping (`toolasha_sync_`: the baseline, the counters, the external-keys
 * registry) decides what every push and pull does, so either pauses the sync.
 * @param {string} storeName - Object store
 * @param {string} key - The damaged record's key
 * @param {Function} [owns] - Ownership to judge by (`ownsKey`, or a build's snapshot of it)
 * @returns {boolean} True when the sync must pause while it is damaged
 */
export function damagedRecordPausesSync(storeName, key, owns = ownsKey) {
    const name = String(key);
    // Legacy key-migration records (`settings_key_migrations_v1_`/`v2_`) share the prefix and are read the same way
    if (name.startsWith(MIGRATION_RECORD_PREFIX) || name.startsWith('toolasha_sync_')) return true;
    return payloadCarriesKey(storeName, key, owns);
}

/** A whole-store read's error that says a record is gone from disk (Firefox's `NotReadableError`, or its wording) */
const DAMAGED_READ_ERROR = /NotReadableError|underlying storage containing the requested data could not be read/i;

/** Damaged records already logged as left out of a sync read, `store:key`, so each is said once a page */
const skippedDamagedLogged = new Set();

/**
 * Log, once per record per page, that a sync went on without a damaged record.
 * @param {string} storeName - Object store
 * @param {Array<string>} keys - The damaged records left out
 */
function noteSkippedDamaged(storeName, keys) {
    for (const key of keys) {
        const id = `${storeName}:${key}`;
        if (skippedDamagedLogged.has(id)) continue;
        skippedDamagedLogged.add(id);
        console.warn(`[Sync] Left a damaged device-local record out of the ${storeName} read: ${key}`);
    }
}

/**
 * Displaced keys whose delete failed, retried by the next pull on this page.
 * A reload forgets them; the owning tracker prunes the key at its next save.
 * @type {Map<string, {store: string, key: string}>}
 */
const pendingDisplacedDeletes = new Map();

/**
 * Retry the displaced-key deletes an earlier pull could not land, for a pull that settles without applying
 * anything (same content, not newer, in step), which would otherwise never reach the retry in `applyPayload`.
 * @returns {Promise<number>} How many deletes are still outstanding
 * @param {Array<{store: string, key: string}>} [deletedOut] - Takes the records whose delete landed now
 */
export async function retryPendingDisplacedDeletes(deletedOut) {
    for (const [id, { store, key }] of [...pendingDisplacedDeletes.entries()]) {
        try {
            const deleted = await storage.delete(key, store, { bypassRestoreLatch: true });
            if (deleted !== false) {
                pendingDisplacedDeletes.delete(id);
                deletedOut?.push({ store, key });
            }
        } catch (error) {
            console.warn('[Sync] Retrying a displaced-key delete failed:', error);
        }
    }
    return pendingDisplacedDeletes.size;
}

/** Test-only: forget the last logged "left out" summary. */
export function resetLeftOutLogForTests() {
    lastLeftOutSummary = null;
    skippedDamagedLogged.clear();
    pendingDisplacedDeletes.clear();
}

/**
 * Build the JSON text to upload.
 *
 * The stores come from `sync-ownership.js`, not from `listStores()`. The
 * database is shared with other userscripts: walking it uploaded their object
 * stores along with ours and wrote them back on every pull. Inside the stores
 * that are shared key-by-key, the keys are filtered the same way and for the
 * same reason.
 *
 * What was left behind is logged as a count and a byte total, and deliberately
 * no more than that — it is the number that says whether the foreign share is
 * growing, and naming another script's keys in a log line would publish what
 * that script stores.
 *
 * @param {'settings'|'everything'} scope - How much to carry
 * @returns {Promise<string>} Payload text, in full-backup format
 */
export async function buildPayloadJSON(scope = 'settings') {
    // Before ownership is read: a prefix another script registered on an
    // earlier page load counts from the first exchange of this one
    await requireExternalKeys();
    // A registry change this device could not save would be published, then
    // undone by a reload, and the next push would erase it from the gist
    await assertExternalKeysSaved();
    const allStores = await storage.listStores();
    const ours = allStores.filter(isSyncedStore);
    // `listStores` answers [] with no connection. The settings store always exists (sync's own records live in
    // it), so a listing without it is one that failed, and building from it would upload `"stores":{}`
    if (!ours.includes(SETTINGS_STORE)) {
        throw new GistError(
            'store-unreadable',
            "This device's stores could not be listed (the database is not available), so nothing was synced. " +
                'Sync tries again later; reload the page if it keeps happening.'
        );
    }
    const storeNames = scope === 'everything' ? ours : ours.filter((name) => name === SETTINGS_STORE);
    // One view of ownership for the whole build. The stores are read one at a
    // time, and a registration landing between two reads must not leave the
    // field naming one registry and the stores carrying another's keys
    const ownership = ownershipSnapshot();

    const parts = [
        `{"formatVersion":${FORMAT_VERSION},`,
        `"exportedAt":${JSON.stringify(new Date().toISOString())},`,
        `"syncScope":${JSON.stringify(scope)},`,
        externalKeysField(ownership.record),
        '"stores":{',
    ];

    // Each store is in hand once read, so handing the page a frame inside one cannot change what it holds
    const slice = createSlicer();
    let first = true;
    let foreignKeys = 0;
    let foreignBytes = 0;
    for (const storeName of storeNames) {
        // A short read would upload a cut-down store over the gist's whole one: it throws instead
        // Judged by the same ownership snapshot as the partition below, so a damaged key is skipped only if
        // this build would have left it out anyway
        const entries = stripExcludedKeys(storeName, await readWholeStore(storeName, ownership.owns));
        const partition = partitionOwnedKeys(storeName, entries, ownership.owns);
        foreignKeys += partition.foreignKeys;
        foreignBytes += partition.foreignBytes;
        const safe = storeName === SETTINGS_STORE ? redactSettingsStore(partition.owned) : partition.owned;
        parts.push(`${first ? '' : ','}${JSON.stringify(storeName)}:${await stringifyEntries(safe, slice)}`);
        first = false;
    }

    const skippedStores = scope === 'everything' ? allStores.length - ours.length : 0;
    if (foreignKeys > 0 || skippedStores > 0) {
        // Every payload build reaches here; say it once per distinct summary
        const summary = `${foreignKeys}|${Math.round(foreignBytes / 1024)}|${skippedStores}`;
        if (summary !== lastLeftOutSummary) {
            lastLeftOutSummary = summary;
            console.info(
                `[Sync] Left out of the payload: ${foreignKeys} key(s) in shared stores (~${Math.round(foreignBytes / 1024)} KB)` +
                    `${skippedStores > 0 ? ` and ${skippedStores} store(s) this script does not own` : ''}.`
            );
        }
    } else {
        // Nothing left out now, so the next omission is news again
        lastLeftOutSummary = null;
    }

    parts.push('}}');
    return parts.join('');
}

/**
 * `JSON.stringify` of a store's entries, one key at a time, so a large store is not one long task.
 * The same text: a value JSON leaves out of an object (undefined, a function) is left out here.
 * @param {Object} entries - A store's entries
 * @param {() => Promise<void>} slice - The build's clock
 * @returns {Promise<string>} The JSON text
 */
async function stringifyEntries(entries, slice) {
    const pieces = [];
    for (const [key, value] of Object.entries(entries)) {
        const text = JSON.stringify(value);
        if (text !== undefined) pieces.push(`${JSON.stringify(key)}:${text}`);
        await slice();
    }
    return `{${pieces.join(',')}}`;
}

/** How long a pull's comparison loops run before handing the page a frame */
const SLICE_BUDGET_MS = 10;

/** How many of a store's records a pull reads in one transaction */
const READ_BATCH = 50;

/**
 * A clock for a long loop: each call answers at once until the slice has run `SLICE_BUDGET_MS`, then
 * yields to the browser and starts the next slice. A storage read in between counts toward the slice: one
 * that settled on a microtask (or deserialized a lot on the page's thread) did not let the page run.
 * Every slice ends a task, hidden tab or not: a loop that starts inside a storage read's success callback
 * keeps that read's transaction open until it does, and an open one holds every tab's writes to its store.
 * @returns {() => Promise<void>} Await once per item
 */
function createSlicer() {
    let sliceStart = performance.now();
    return async () => {
        if (performance.now() - sliceStart < SLICE_BUDGET_MS) return;
        await pageFrame();
        sliceStart = performance.now();
    };
}

/**
 * Hand the page a frame, or in a hidden tab end the task. A hidden tab paints nothing a frame could save, and
 * its timers are throttled to one a second or slower, so a pull waiting on one there would hold the restore —
 * and every write queued behind it — for minutes. It still ends the task: run as one unbroken chain of
 * microtasks, a merge begun right after a storage read kept that read's transaction from committing, and
 * every tab's writes to the store waited behind it (10-25 s stalls, about once an hour, from a hidden leader).
 * @returns {Promise<void>} Settles on the next frame, or on the next task in a hidden tab
 */
async function pageFrame() {
    if (globalThis.document?.visibilityState === 'hidden') {
        await nextTask();
        return;
    }
    await yieldToBrowser();
}

/**
 * Settle on the next task, through a message port: messages are not throttled in a background tab the way
 * timers are. A timer races it, so a port that never delivers costs a throttled wait, not a hung sync. With no
 * `MessageChannel` at all it settles at once, as a hidden tab's slice did before.
 * @returns {Promise<void>} Settles on the next task
 */
function nextTask() {
    if (typeof MessageChannel !== 'function') return Promise.resolve();
    return new Promise((resolve) => {
        let channel = null;
        let settled = false;
        let timer = null;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            // Closed, a port neither keeps a worker alive nor holds a handler
            if (channel) {
                channel.port1.onmessage = null;
                channel.port1.close();
                channel.port2.close();
            }
            resolve();
        };
        timer = setTimeout(done, 0);
        try {
            channel = new MessageChannel();
            channel.port1.onmessage = done;
            channel.port2.postMessage(null);
        } catch {
            // The timer still ends the wait
        }
    });
}

/** Below this, a payload is parsed in one go: the work is smaller than one look at the clock is worth */
const SPLIT_PARSE_MIN_CHARS = 1 << 20;

/**
 * The index just past a JSON string that starts at `start`, or -1 when it does not end.
 * @param {string} text - The text
 * @param {number} start - Index of the opening quote
 * @returns {number} Index after the closing quote
 */
function skipString(text, start) {
    let index = start + 1;
    for (;;) {
        const quote = text.indexOf('"', index);
        if (quote < 0) return -1;
        let backslashes = 0;
        while (text.charCodeAt(quote - 1 - backslashes) === 92) backslashes += 1;
        if (backslashes % 2 === 0) return quote + 1;
        index = quote + 1;
    }
}

/**
 * The index just past the JSON value at `start`, or -1 when the text is not shaped as JSON there. It checks
 * only enough to find the end: parsing the span is what validates it.
 * @param {string} text - The text
 * @param {number} start - Index of the value's first character
 * @returns {number} Index after the value
 */
function skipValue(text, start) {
    const first = text.charCodeAt(start);
    if (first === 34) return skipString(text, start);
    if (first !== 123 && first !== 91) {
        let index = start;
        for (; index < text.length; index += 1) {
            const code = text.charCodeAt(index);
            if (code === 44 || code === 125 || code === 93 || code <= 32) break;
        }
        return index > start ? index : -1;
    }
    let depth = 0;
    for (let index = start; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code === 34) {
            index = skipString(text, index);
            if (index < 0) return -1;
            index -= 1;
        } else if (code === 123 || code === 91) {
            depth += 1;
        } else if (code === 125 || code === 93) {
            depth -= 1;
            if (depth === 0) return index + 1;
        }
    }
    return -1;
}

/** The index of the first character at or after `index` that is not JSON whitespace */
function skipSpace(text, index) {
    let at = index;
    for (;;) {
        const code = text.charCodeAt(at);
        if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return at;
        at += 1;
    }
}

/**
 * Walk the members of the JSON object at `start`, handing each to `member`, which yields as it likes.
 * @param {string} text - The text
 * @param {number} start - Index of the opening brace
 * @param {(key: string, valueStart: number, valueEnd: number) => Generator} member - Takes one member
 * @returns {Generator<void, number>} Steps; returns the index after the closing brace. Throws on any other shape
 */
function* walkObject(text, start, member) {
    let at = skipSpace(text, start + 1);
    if (text.charCodeAt(at) === 125) return at + 1;
    for (;;) {
        if (text.charCodeAt(at) !== 34) throw new SyntaxError('Not an object member');
        const keyEnd = skipString(text, at);
        if (keyEnd < 0) throw new SyntaxError('Unterminated key');
        const key = JSON.parse(text.slice(at, keyEnd));
        const colon = skipSpace(text, keyEnd);
        if (text.charCodeAt(colon) !== 58) throw new SyntaxError('No colon after a key');
        const valueStart = skipSpace(text, colon + 1);
        const valueEnd = skipValue(text, valueStart);
        if (valueEnd < 0) throw new SyntaxError('Value does not end');
        yield* member(key, valueStart, valueEnd);
        at = skipSpace(text, valueEnd);
        const next = text.charCodeAt(at);
        if (next === 125) return at + 1;
        if (next !== 44) throw new SyntaxError('No comma between members');
        at = skipSpace(text, at + 1);
    }
}

/** Set a member the way `JSON.parse` does: `__proto__` is an ordinary own property */
function setMember(target, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
        target[key] = value;
    }
}

/**
 * `JSON.parse` of a payload, a key at a time.
 *
 * One parse of a whole payload is the longest task a sync puts on the page, about half a second on a played-in
 * "everything" payload, and a sync does several. A payload is mostly thousands of small values two levels under
 * `stores`, so each is parsed from its own slice of the text with a step between. The same value comes out:
 * anything this walk does not recognize, valid or not, is handed to `JSON.parse` whole, which decides.
 * @param {string} text - Payload text
 * @param {number} [minChars] - Parse a shorter text in one go
 * @returns {Generator<void, *>} Steps; returns the parsed payload, and throws as `JSON.parse` throws
 */
function* parsePayloadSteps(text, minChars = SPLIT_PARSE_MIN_CHARS) {
    if (typeof text !== 'string' || text.length < minChars) return JSON.parse(text);
    const payload = {};
    try {
        const root = skipSpace(text, 0);
        if (text.charCodeAt(root) !== 123) return JSON.parse(text);
        const parseSpan = (from, to) => JSON.parse(text.slice(from, to));
        const end = yield* walkObject(text, root, function* (field, fieldStart, fieldEnd) {
            if (field !== 'stores' || text.charCodeAt(fieldStart) !== 123) {
                setMember(payload, field, parseSpan(fieldStart, fieldEnd));
                return;
            }
            const stores = {};
            setMember(payload, field, stores);
            yield* walkObject(text, fieldStart, function* (storeName, storeStart, storeEnd) {
                if (text.charCodeAt(storeStart) !== 123) {
                    setMember(stores, storeName, parseSpan(storeStart, storeEnd));
                    return;
                }
                const entries = {};
                setMember(stores, storeName, entries);
                yield* walkObject(text, storeStart, function* (key, valueStart, valueEnd) {
                    setMember(entries, key, parseSpan(valueStart, valueEnd));
                    yield;
                });
            });
        });
        if (skipSpace(text, end) !== text.length) return JSON.parse(text);
    } catch {
        return JSON.parse(text);
    }
    return payload;
}

/**
 * {@link parsePayloadSteps}, handing the page a frame as it goes.
 * @param {string} text - Payload text
 * @param {{minChars?: number}} [options] - `minChars` lowers the size it splits from, for a test
 * @returns {Promise<*>} The parsed payload; rejects as `JSON.parse` throws
 */
export function parsePayloadSliced(text, { minChars = SPLIT_PARSE_MIN_CHARS } = {}) {
    return runStepsSliced(parsePayloadSteps(text, minChars));
}

/**
 * `JSON.stringify` of a payload, a key at a time: the same text.
 * @param {Object} payload - A payload, with its stores of entries
 * @returns {Generator<void, string>} Steps; returns the text
 */
function* stringifyPayloadSteps(payload) {
    const fields = [];
    for (const [field, value] of Object.entries(payload)) {
        const isStores = field === 'stores' && isPlainRecord(value);
        const text = isStores ? yield* stringifyStoresSteps(value) : JSON.stringify(value);
        if (text !== undefined) fields.push(`${JSON.stringify(field)}:${text}`);
    }
    return `{${fields.join(',')}}`;
}

/**
 * The `stores` member of a payload as JSON text.
 * @param {Object} stores - Entries by store name
 * @returns {Generator<void, string>} Steps; returns the text
 */
function* stringifyStoresSteps(stores) {
    const pieces = [];
    for (const [storeName, entries] of Object.entries(stores)) {
        let text;
        if (isPlainRecord(entries)) {
            const members = [];
            for (const [key, value] of Object.entries(entries)) {
                const valueText = JSON.stringify(value);
                if (valueText !== undefined) members.push(`${JSON.stringify(key)}:${valueText}`);
                yield;
            }
            text = `{${members.join(',')}}`;
        } else {
            text = JSON.stringify(entries);
        }
        if (text !== undefined) pieces.push(`${JSON.stringify(storeName)}:${text}`);
    }
    return `{${pieces.join(',')}}`;
}

/** Whether a value is an object JSON writes member by member, with no `toJSON` of its own to ask */
const isPlainRecord = (value) =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof value.toJSON !== 'function';

/**
 * {@link stringifyPayloadSteps}, handing the page a frame as it goes.
 * @param {Object} payload - A payload
 * @returns {Promise<string>} The JSON text
 */
export function stringifyPayloadSliced(payload) {
    return runStepsSliced(stringifyPayloadSteps(payload));
}

/**
 * Run a step generator to its end in one go.
 * @param {Generator} steps - Yields between units of work, returns the answer
 * @returns {*} Its return value
 */
function runSteps(steps) {
    for (;;) {
        const step = steps.next();
        if (step.done) return step.value;
    }
}

/**
 * Run a step generator to its end, handing the page a frame whenever a slice has run its budget.
 * Same work, same answer as {@link runSteps}.
 * @param {Generator} steps - Yields between units of work, returns the answer
 * @returns {Promise<*>} Its return value
 */
async function runStepsSliced(steps) {
    const slice = createSlicer();
    for (;;) {
        const step = steps.next();
        if (step.done) return step.value;
        await slice();
    }
}

/**
 * `storage.tryGet` for several keys of one store at once.
 * @param {Array<string>} keys - Storage keys
 * @param {string} storeName - Object store
 * @returns {Promise<Map<string, {found: boolean, value: *}>|null>} The reads; null when they must be made one
 *   by one (the batch failed, or this storage cannot batch)
 */
async function readMany(keys, storeName) {
    if (typeof storage.tryGetMany !== 'function') return null;
    try {
        const reads = await storage.tryGetMany(keys, storeName);
        if (!(reads instanceof Map) || keys.some((key) => !reads.has(key))) return null;
        return reads;
    } catch (error) {
        console.warn(`[Sync] Could not read ${storeName} in one go; reading key by key:`, error);
        return null;
    }
}

/**
 * Fold this device's histories into an incoming payload, key by key.
 *
 * Everything `importEverything` writes, it writes whole — which for a history
 * that both devices added to means the loser's additions are gone. Every such
 * record already owns a fold (it needs one for two tabs on one machine); the
 * owning feature declares it through `utils/sync-merge-registry.js`, and this
 * is where a pull consults it.
 *
 * The payload value is *replaced* with the fold rather than written separately,
 * so the import that follows is still one transaction per store and there is
 * still exactly one writer.
 *
 * A key with no registration, or one this device has never stored, is left as
 * it came down — nothing to combine, so the whole-key write is correct.
 *
 * A key whose local value cannot be *read* is a different case, and the one
 * that has to be got right: `storage.tryGet` answers `null` for a read that
 * failed and `{found: false}` for a key that is simply not here, and treating
 * them alike meant an aborted read handed the record straight to the whole-key
 * write — this device's entries destroyed by the exact failure that made them
 * invisible, with nothing said about it. So the key is *dropped from the
 * payload* instead: whatever is on disk stays, and the caller is told, because
 * the record it names did not get the downloaded copy.
 *
 * The caller must have quiesced writers first. `storage.tryGet` reads
 * IndexedDB, and `storage.set` debounces for three seconds — so a base read
 * while writes are still queued omits everything recorded in that window,
 * `importEverything` flushes the queue on its way in, and the union computed
 * from the stale base is then written straight back over the entry that just
 * landed. See {@link applyPayload}.
 *
 * A merge that throws holds its entire store back, just like a failure inside
 * the write transaction. Companion tombstones must not land without their
 * records, and a retry must not turn yesterday's safely held transaction failure
 * into today's whole-key overwrite merely because its local copy is visible sooner.
 *
 * A fold that comes out exactly as the copy it was built on adds nothing, and
 * is noted (`same`) so the import leaves the key alone. Not left to the later
 * comparison against a fresh read: another tab of this browser can save the
 * record in between — its own debounce queue is not this tab's to flush — and
 * that fresher copy then differed from the fold, which was written over it,
 * counted as combined and asked for a reload over nothing.
 *
 * With a baseline (the automatic merge's, see {@link applyPayload}) the fold
 * also asks which side moved since the last exchange, as the upload merge does
 * (see {@link mergeForUpload}). A download still holding the value this device
 * settled on at that exchange carries nothing new: it is left out unfolded. In
 * one browser that is every startup pull of the leader tab's own push, and the
 * fold — the download winning every tie — handed back the push-time copy of
 * whatever a sibling tab had updated since, wrote it over the newer one and
 * latched the store. When the gist is unmoved but the exchange left it ahead of
 * this device (a merged upload), the fold still runs, with this device's copy
 * as the side that wins ties if it has moved since — unless the registration
 * has its own pull fold, which is kept. A baseline entry whose local half is
 * unknown (a record an earlier pull held back), and a key a full-backup restore
 * wrote (see {@link RESTORED_BASELINE}), take the plain fold.
 *
 * @param {Object} payload - Parsed payload; its store values are mutated in place
 * @param {Record<string, *>|null} [baseline] - Hashes at the last exchange, or null for the plain fold
 * @param {Set<string>|null} [plainFold] - `baselineId`s that take the plain fold whatever the baseline says
 *   (records an earlier pull held back, being retried)
 * @param {((storeName: string, key: string) => boolean)|null} [keepLocal=null] - Keys of a stale copy a build that does not raise the counter wrote
 *   (see `applyPayload`): this device's copy is the side that wins what a fold cannot combine, as when only it moved
 * @returns {Promise<{merged: Array<{store: string, key: string, label: string}>,
 *   failed: Array<{store: string, key: string, label: string}>,
 *   held: Array<{store: string, key: string, label: string}>,
 *   same: Set<string>, refolds: Record<string, Record<string, Function>>, refolded: Map<string, Object|null>}>} What was combined, what took the
 *   no download because the merge failed, what was held back because the local copy could not be read, (as `baselineId`s) the
 *   folds that added nothing, and per store the fold each folded key's write redoes against what is stored by
 *   then (see {@link refoldAgainstStored}), with transaction-time row counts used only after commit
 */
async function mergeLocalHistories(payload, baseline = null, plainFold = null, keepLocal = null) {
    const merged = [];
    const failed = [];
    const held = [];
    const same = new Set();
    const refolds = {};
    const refolded = new Map();

    const slice = createSlicer();
    for (const [storeName, entries] of Object.entries(payload?.stores || {})) {
        if (!entries || typeof entries !== 'object') continue;

        // What came down, whole and before any fold below replaces a value: a pull fold may need to read what
        // the rest of the download says, and a fold in this loop may prune what it reads
        const context = { download: { ...entries } };
        // Keys captured up front: an unreadable base deletes its own key below
        const registered = [];
        for (const key of Object.keys(entries)) {
            const registration = mergeForKey(storeName, key);
            if (registration) registered.push({ key, registration });
        }
        // One read per `READ_BATCH` records rather than one round trip apiece (a batch, not the whole store, so
        // no one read hands the page a store's worth of values to deserialize). A batch that could not be
        // trusted, or a storage without batches, reads its keys one by one, so a key whose own read fails is
        // still the one held back
        let batch = null;
        for (let index = 0; index < registered.length; index += 1) {
            const { key, registration } = registered[index];
            if (index % READ_BATCH === 0) {
                batch = await readMany(
                    registered.slice(index, index + READ_BATCH).map((entry) => entry.key),
                    storeName
                );
            }
            await slice();
            try {
                const probed = batch ? batch.get(key) : await storage.tryGet(key, storeName);
                if (probed === null) {
                    // Read failed — not "nothing stored". This device may hold
                    // entries the union would have kept, and they are exactly
                    // what a whole-key write would destroy. Hold the download
                    // back rather than overwrite a base we could not see.
                    console.error(`[Sync] ${storeName}/${key} could not be read; keeping this device's copy.`);
                    delete entries[key];
                    held.push({ store: storeName, key, label: registration.label });
                    continue;
                }
                // What the fold reads beside the key. A copy that cannot be read is not an empty one: folded without
                // this device's deletions, the download would bring back what it deleted
                const beside = await readCompanions(registration, storeName, key);
                if (beside === null) {
                    delete entries[key];
                    held.push({ store: storeName, key, label: registration.label });
                    continue;
                }
                // Only a merge that names companions reads this; every other keeps the context it had
                const foldContext = registration.companions
                    ? { ...context, key, sides: [beside, context.download] }
                    : context;
                const id = baselineId(storeName, key);
                // A key a full-backup restore wrote is folded whatever the last
                // exchange was: the restored copy can lack entries the gist holds
                const restored = restoredKey(baseline?.[RESTORED_BASELINE], storeName, key);
                const was = baseline && !restored && !plainFold?.has(id) ? readBaselineEntry(baseline[id]) : null;
                const gistUnmoved = Boolean(was) && was.local !== null && valueHash(entries[key]) === was.gist;
                const incoming = entries[key];
                // Decide again from the transaction's local copy. An absent probe cannot tell whether
                // another tab's newly recreated value moved from the local half of an asymmetric baseline.
                const fold = (local, pulled = incoming) => {
                    if (gistUnmoved && was.local === was.gist) return local;
                    const localWins =
                        (Boolean(keepLocal?.(storeName, key)) || (gistUnmoved && valueHash(local) !== was.local)) &&
                        registration.mergeForPull === registration.merge;
                    return localWins
                        ? registration.merge(pulled, local, registration.companions ? foldContext : undefined)
                        : registration.foldPull(local, pulled, foldContext);
                };
                // The report is only consumed for committed keys. A later abort invalidates every outcome here.
                const recordRefold = (refold) => (stored, value) => {
                    const localRows = countRows(stored);
                    const pulledRows = countRows(incoming);
                    const next = refold(stored, value);
                    refolded.set(
                        id,
                        stored == null
                            ? null
                            : {
                                  store: storeName,
                                  key,
                                  label: registration.label,
                                  counts: { local: localRows, pulled: pulledRows, merged: countRows(next) },
                              }
                    );
                    return next;
                };
                if (!probed.found || probed.value == null) {
                    // Nothing here, but the keys beside it have a say: no session running is an answer when the
                    // one the gist names was deleted here
                    if (Object.keys(beside).length > 0) entries[key] = fold(null);
                    (refolds[storeName] ||= {})[key] = recordRefold(refoldIfAppeared(fold));
                    continue;
                }
                if (gistUnmoved && was.local === was.gist) {
                    // Settled at the last exchange and unmoved since: nothing here
                    // is news. The entry is set to this device's copy, so a rule
                    // that puts the key back in the write (a record's tombstones
                    // in `weighAgainstLocal`) writes what is here, not the older gist
                    entries[key] = probed.value;
                    same.add(id);
                    // ...and what is here when it lands, should a save land first. Most such keys are left
                    // out of the write altogether, so the copy is serialized only if the fold runs
                    const settled = probed.value;
                    (refolds[storeName] ||= {})[key] = recordRefold(
                        refoldAgainstStored(() => stableStringify(settled), null)
                    );
                    continue;
                }
                // Row counts for the pull report, taken before the fold so a merge that edits its inputs cannot
                // change them. Numbers only: the report never holds a value.
                const localRows = countRows(probed.value);
                const pulledRows = countRows(incoming);
                const next = fold(probed.value);
                if (next === undefined) throw new Error('The merge returned no value');
                entries[key] = next;
                merged.push({
                    store: storeName,
                    key,
                    label: registration.label,
                    counts: { local: localRows, pulled: pulledRows, merged: countRows(entries[key]) },
                });
                if (entries[key] === probed.value) {
                    // The fold handed back the copy it was built on (a union that added nothing): the same
                    // without serializing either. Nothing mutates the copy before the write, so its text
                    // is taken only if a write's refold asks for it
                    same.add(id);
                    const kept = probed.value;
                    let keptText = null;
                    (refolds[storeName] ||= {})[key] = recordRefold(
                        refoldAgainstStored(() => (keptText ??= stableStringify(kept)), fold, incoming)
                    );
                    continue;
                }
                const probedText = stableStringify(probed.value);
                if (stableStringify(entries[key]) === probedText) {
                    same.add(id);
                } else if (registration.sameAs?.(probed.value, entries[key])) {
                    // A fold that only added defaults or took view state from the download: this device's copy
                    // stays as it is, so the key is neither written nor latched. Set to the copy held, like the
                    // settled case above, in case a later rule puts the key back in the write
                    entries[key] = probed.value;
                    same.add(id);
                }
                (refolds[storeName] ||= {})[key] = recordRefold(refoldAgainstStored(() => probedText, fold, incoming));
            } catch (error) {
                console.error(`[Sync] Merging ${storeName}/${key} failed; keeping this device's store:`, error);
                failed.push({ store: storeName, key, label: registration.label });
            }
        }
    }

    return { merged, failed, held, same, refolds, refolded };
}

/**
 * This device's copies of the keys a fold reads beside its own (a registration's `companions`).
 * @param {Object} registration - From `mergeForKey`
 * @param {string} storeName - Object store
 * @param {string} key - The key being folded
 * @returns {Promise<Record<string, *>|null>} The stored ones by key; null when one could not be read
 */
async function readCompanions(registration, storeName, key) {
    const beside = {};
    for (const companion of registration.companions?.(key) || []) {
        const read = await storage.tryGet(companion, storeName);
        if (!read) {
            console.error(`[Sync] ${storeName}/${companion} could not be read; leaving ${key} as it is.`);
            return null;
        }
        if (read.found) beside[companion] = read.value;
    }
    return beside;
}

/**
 * The fold a pull's write of a folded key redoes inside its own transaction.
 *
 * The fold above is computed from a read made well before the import writes: every other
 * key's read, each store's comparison read and the earlier stores' writes all come between.
 * A save that lands in that gap — another tab's, or one of this tab's own `storage.update`
 * writers, which the restore hold does not stop (the self-use marks, the party roster) —
 * would be overwritten by a fold of the copy before it, and for a record with no copy in
 * memory to save again that change is simply gone. So the write reads the key once more in
 * its transaction: unchanged, it writes the fold as computed; changed, it folds the download
 * onto what is stored now, the same way.
 * @param {() => string} probedText - `stableStringify` of the local copy the fold was computed from
 * @param {((local: *) => *)|null} fold - The same fold, for another local copy; null for a key the pull
 *   leaves as this device's, whose newer stored copy is then written back as it is
 * @param {*} [incoming] - The download's copy, written as it is when nothing is stored any more (as a
 *   pull onto a device holding nothing writes it)
 * @returns {(stored: *, value: *) => *} A storage fold: `(stored, value)`, `value` being the fold as computed
 */
function refoldAgainstStored(probedText, fold, incoming) {
    return (stored, value) => {
        if (stored === undefined || stored === null) return fold ? incoming : value;
        if (stableStringify(stored) === probedText()) return value;
        return fold ? fold(stored) : stored;
    };
}

/**
 * The fold a pull's write of a key it read as absent redoes inside its own transaction.
 *
 * The gap {@link refoldAgainstStored} closes is just as open for a key nothing held at the read, and the loss is
 * worse: the first fill of a day, written by another tab in the gap, went under the whole download while its baseline
 * stayed moved, so that fill was gone for good. A key still absent is the plain write it always was.
 * @param {Function} fold - The key's pull policy, evaluated against the stored local copy
 * @returns {(stored: *, value: *) => *} A storage fold: `(stored, value)`, `value` being what the pull would write
 */
function refoldIfAppeared(fold) {
    return (stored, value) => (stored === undefined || stored === null ? value : fold(stored, value));
}

/**
 * Write a downloaded payload into local storage.
 *
 * The local token is never overwritten — it was redacted before upload, so a
 * payload cannot carry one, and `importEverything` writes whole keys. The
 * settings map is one such key, so the incoming map is merged over the local one
 * with the local token put back, rather than replacing it wholesale and leaving
 * this device unable to sync again. The device-local settings
 * ({@link DEVICE_LOCAL_SETTING_IDS}) are held back the same way, for a different
 * reason: this machine's core count is the only true one here.
 *
 * Additive histories are combined rather than replaced, always — see
 * {@link mergeLocalHistories}. A record that can only gain entries has no
 * reading of "apply the remote copy" under which discarding this device's
 * entries is what the user meant, so there is no option to; the pull's only
 * real choice is what happens to the records that *can't* be combined, and
 * those still take the remote wholesale.
 *
 * Settings maps are folded per setting. A pull someone asked for keeps the
 * rule it always had — the download wins every setting it names — while the
 * automatic paths pass `{mode: 'merge'}`, where the newer change wins by its
 * stamp ({@link localStampWins}). Either way each map's stamps record is
 * rewritten to match the values that were kept, so it stays true of them.
 *
 * In `merge` mode a whole-value key (no registered merge, not a settings map)
 * keeps this device's value when the download's value is the one this device
 * last exchanged and this device's has moved since — see {@link wholeKeyHashes}
 * for the baseline. Otherwise, and always outside `merge` mode, the download
 * is written as before.
 *
 * `keepLocal` is for a download a build that does not raise the counter wrote (#1354): a build from before
 * 3.65 pushes its whole copy without merging first, so every value this device changed since that build last
 * pulled comes down at its old value, and the baseline reads that as the gist's move. Then this device keeps
 * every whole-value key it holds, and wins what a fold cannot combine; histories, records and settings maps
 * (by their stamps, which merge mode uses) are still folded, so the older build's additions land. That build's
 * own change to a whole-value key is lost, as it was before.
 *
 * @param {string} json - Payload text as produced by `buildPayloadJSON()`
 * @param {{mode?: 'pull'|'merge', baseline?: Record<string, string>|null, retryHeld?: boolean,
 *   heldKeys?: Array<{store: string, key: string}>|null, canContinue?: () => boolean, keepLocal?: boolean|Array<[string, string]>|null}}
 *   [options] - How settings
 *   both sides set are decided, this device's per-key hashes of the last exchange, whether this pull retries
 *   records an earlier one held back, and which ones: their folds ignore the baseline (every fold does when a
 *   retry cannot say which); and whether the caller still owns the operation, asked before the restore hold is
 *   taken and again right before the import writes — false at either returns `{superseded: true}` with nothing
 *   written
 * @returns {Promise<{superseded: true}|{restored: Record<string, number>, expected: Record<string, number>,
 *   failed: Array<Object>, complete: boolean, merged: Array<Object>, mergeFailed: Array<Object>,
 *   mergeHeld: Array<Object>, exportedAt: string|null, applied: string}>}
 *   What landed, how many keys each store was asked for (the figure the pull summary
 *   subtracts the folds from), whether all of it did, which records could not be
 *   combined, which were held back because this device's copy could not be read, and
 *   the payload text as actually applied
 */
export async function applyPayload(
    json,
    {
        mode = 'pull',
        baseline = null,
        retryHeld = false,
        heldKeys = null,
        canContinue = () => true,
        keepLocal: keepLocalOption = false,
    } = {}
) {
    // `true` for every whole-value key, or the `[store, key]` pairs a folded restore named
    const keepLocal = localKeeper(keepLocalOption);
    // Each phase is named for the PFormance stall ledger; observation only
    const phase = (name, fn) => syncPhase('pull', name, fn);
    const payload = await phase('parse', () => parsePayloadSliced(json));
    await pageFrame();
    // Before anything is dropped as unowned: keys another script registered,
    // on this device on an earlier load or on another device, are carried
    await requireExternalKeys();
    // ...and saved before anything lands: a key applied under a prefix this
    // device then forgets on reload is one its next push drops from the gist
    learnPayloadExternalKeys(payload);
    await assertExternalKeysSaved();
    // After the foreign stores are dropped: what another script keeps in a
    // gist written by an older build is not this pull's to judge
    const droppedUnowned = dropUnownedFromPayload(payload);
    assertApplicable(payload);
    const settingsStore = payload?.stores?.[SETTINGS_STORE];

    // A takeover or character switch during the waits above leaves this download to the operation that
    // replaced it. Outside the `try`, so this call never ends a restore hold it did not take
    if (!canContinue()) return { superseded: true };

    // Land the debounce queue before ANY local reads, including the settings
    // preserved below. Both getAll and tryGet read IndexedDB, so preserving a
    // token or a recent setting before this flush would write its old value
    // back over the queued edit, just like merging a history from a stale base.
    /** This device's key-migration records before the pull forgot any, with the maps they describe as read then */
    let migrationRecords = null;
    /** What the pull wrote and deleted, told to the pull listeners once the restore hold has ended */
    let announcement = null;
    let result;
    /** The write-time folds of the settings maps and their stamps, by key (see `settingsMapWriteFold`) */
    const settingsFolds = {};
    /** Whether `importEverything` was reached: from there its own failure path owns the migration records */
    let importStarted = false;
    try {
        await storage.beginRestore?.();

        if (settingsStore) {
            // A short read throws: folded over an empty map, the download would take every setting and
            // this device's token, and the migration records below would be read as none
            const local = await readWholeStore(SETTINGS_STORE);
            for (const [key, incoming] of Object.entries(settingsStore)) {
                if (!key.startsWith('script_settingsMap')) continue;
                const stampKey = `${SETTING_STAMPS_PREFIX}${key}`;
                const folded = foldSettingsMap(
                    local[key],
                    incoming,
                    readStamps(local[stampKey]),
                    readStamps(settingsStore[stampKey]),
                    mode === 'merge',
                    true
                );
                settingsStore[key] = folded.value;
                if (folded.stamps) settingsStore[stampKey] = folded.stamps;
                else delete settingsStore[stampKey];
                settingsFolds[key] = settingsMapWriteFold(local[key]);
                settingsFolds[stampKey] = settingsStampsWriteFold(readStamps(local[stampKey]));
            }
            // Stamps describe the map they sit beside. A payload carrying stamps
            // for a map it does not carry has nothing to say about this one's
            for (const key of Object.keys(settingsStore)) {
                if (!key.startsWith(SETTING_STAMPS_PREFIX)) continue;
                if (!Object.hasOwn(settingsStore, key.slice(SETTING_STAMPS_PREFIX.length))) delete settingsStore[key];
            }
            // Device-local bookkeeping is never taken from a payload, even one
            // written by an older build that did not redact it
            for (const key of Object.keys(settingsStore)) {
                if (LOCAL_ONLY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) delete settingsStore[key];
            }
            // A settings map here lands the same way copySettingsFromCharacter and
            // importSettings do: whole, from somewhere else. A payload written by a
            // build older than a merge carries the retired ids and none of the ids
            // that replaced them, while this profile's key-migration record still
            // says those carries are done — so the settings the merge produced read
            // as never chosen and fall back to schema defaults. Forget the record
            // for exactly the maps that did not bring their own (see
            // reconcileKeyMigrationState), so the next load reconciles what this
            // pull actually landed.
            const records = Object.fromEntries(
                Object.entries(local || {}).filter(([key]) => key.startsWith(MIGRATION_RECORD_PREFIX))
            );
            const maps = {};
            for (const key of Object.keys(records)) {
                const mapKey = mapKeyOfRecord(key);
                if (mapKey) maps[mapKey] = local[mapKey];
            }
            migrationRecords = { records, maps };
            // A map that comes down exactly as this device holds it does not
            // land (see `dropUnchangedKeys`), so its record still matches it
            const landing = Object.keys(settingsStore).filter(
                (key) =>
                    !key.startsWith('script_settingsMap') ||
                    !Object.hasOwn(local || {}, key) ||
                    stableStringify(local[key]) !== stableStringify(settingsStore[key])
            );
            await settingsStorage.reconcileKeyMigrationState(landing);
        }

        // A retry of held-back records re-reads the version whose baseline already names them: those
        // take the plain fold, every other record still the baseline's. A retry that cannot say which
        // records were held (a marker from an older build) folds them all plainly
        const heldIds =
            retryHeld && Array.isArray(heldKeys)
                ? new Set(heldKeys.map((entry) => baselineId(entry?.store, entry?.key)))
                : null;
        const foldBaseline = mode === 'merge' && (!retryHeld || heldIds) ? baseline : null;
        // A retired key this device no longer holds lands in the keys it was split into
        // (see `splitRetiredKey`); one this device still holds is folded as before
        let splitRetired = false;
        for (const [storeName, entries] of Object.entries(payload?.stores || {})) {
            if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
            for (const key of Object.keys(entries)) {
                if (!mergeForKey(storeName, key)?.split) continue;
                const probed = await storage.tryGet(key, storeName);
                if (!probed || (probed.found && probed.value != null)) continue;
                if (splitRetiredKey(storeName, entries, key)) splitRetired = true;
            }
        }
        const histories = await phase('merge', () => mergeLocalHistories(payload, foldBaseline, heldIds, keepLocal));
        const mergeHeld = [...histories.held, ...histories.failed];
        // A failure during the initial fold is the same safety decision as a failed transaction fold.
        // Hold the whole store, including companions and successful neighboring folds. In particular,
        // retrying a transaction-held key must not overwrite it via the earlier fold's old fallback.
        const blockedStores = new Map();
        for (const { store } of histories.failed) {
            if (blockedStores.has(store)) continue;
            blockedStores.set(store, Object.keys(stripExcludedKeys(store, payload.stores[store])).length);
            delete payload.stores[store];
        }
        // One store read at a time, each let go before the next: what this
        // device moved since the last exchange is kept (merge mode), and what it
        // already holds is noted, to be left out once `applied` is taken below
        const { sameByStore, retentionDropped, displaced, tombstoneBase } = await phase('weigh', () =>
            weighAgainstLocal(payload, mode === 'merge' ? baseline : null, histories.same, keepLocal)
        );

        // What is remembered as "the state of this device" has to be what was
        // actually written. `mergeLocalHistories` (and the settings fix-ups
        // above) mutate the payload, so the downloaded text no longer describes
        // what landed — hashing it made every later rebuild compare unequal,
        // which read as "this device has changed" and raised a conflict on
        // every silent pull until an auto-push happened to reset it.
        // Re-serialising only when something was rewritten keeps the common
        // no-op pull free.
        const rewrote =
            histories.merged.length > 0 ||
            mergeHeld.length > 0 ||
            droppedUnowned ||
            retentionDropped ||
            splitRetired ||
            Boolean(settingsStore);
        // ...and again around re-serializing it, which costs about as much
        if (rewrote) await pageFrame();
        let applied = rewrote ? await phase('serialize', () => stringifyPayloadSliced(payload)) : json;
        if (rewrote) await pageFrame();

        // After `applied`, which describes the data as it now stands here: a
        // key left out below already holds its value
        const { unchanged, unchangedKeys } = dropUnchangedKeys(payload, sameByStore);
        const changed = (entry) => !unchangedKeys.has(baselineId(entry.store, entry.key));
        // The merged count is re-read from the payload as it now stands: `weighAgainstLocal` and the retention
        // rules may have changed the value after the fold, and the report should count what is about to be written
        let merged = histories.merged.filter(changed).map((entry) => {
            const stored = payload?.stores?.[entry.store];
            if (!entry.counts || !stored || !Object.hasOwn(stored, entry.key)) return entry;
            return { ...entry, counts: { ...entry.counts, merged: countRows(stored[entry.key]) } };
        });
        let mergeFailed = [...histories.failed];
        // What the import wrote that no fold produced, named for the pull summary: every key it wrote, less
        // the folds. Failed stores contribute no writes. The importer's own list
        // counts the tombstone companions its reconciliation adds; the payload's keys are the fallback.
        const payloadKeys = {};
        for (const [storeName, entries] of Object.entries(payload?.stores || {})) {
            if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
            payloadKeys[storeName] = Object.keys(stripExcludedKeys(storeName, entries));
        }

        // Last check before the import writes, with no wait between it and the write: everything above (the
        // local reads, the folds, the weighing) can outlast a takeover or a character switch, and the import
        // would land the old download under the new session and latch its stores. Nothing has been written
        // yet but the key-migration records this pull forgot, which go back as they were
        if (!canContinue()) {
            await restoreMigrationRecords(migrationRecords);
            return { superseded: true };
        }
        let imported;
        importStarted = true;
        try {
            imported = await phase('write', () =>
                importEverything(payload, {
                    liveSafeMerge: true,
                    folds: withSettingsFolds(histories.refolds, settingsFolds),
                    strictFolds: true,
                    tombstoneBase,
                })
            );
        } catch (error) {
            await restoreMigrationRecords(migrationRecords);
            throw error;
        }
        const { latched, latchedKeys } = imported;
        const restored = { ...imported.restored };
        const expected = { ...imported.expected };
        for (const [store, count] of blockedStores) {
            restored[store] = 0;
            expected[store] = count;
        }
        const committed = imported.writtenKeys ?? payloadKeys;
        const mergedById = new Map(merged.map((entry) => [baselineId(entry.store, entry.key), entry]));
        for (const [id, entry] of histories.refolded) {
            if (entry) mergedById.set(id, entry);
            else mergedById.delete(id);
        }
        const didCommit = (entry) => committed[entry.store]?.includes(entry.key);
        merged = [...mergedById.values()].filter(didCommit);
        mergeFailed = mergeFailed.filter((entry) => blockedStores.has(entry.store) || didCommit(entry));
        for (const entry of imported.foldFailed || []) {
            const failure = { ...entry, label: mergeForKey(entry.store, entry.key)?.label || entry.key };
            mergeFailed.push(failure);
            mergeHeld.push(failure);
        }
        // Manual pulls fingerprint `applied` instead of rebuilding the local payload. Keep unchanged
        // keys from the pre-write snapshot, replacing only values the transaction actually committed.
        if (histories.refolded.size && imported.writtenValues) {
            const actual = await phase('parse-committed', () => parsePayloadSliced(applied));
            for (const [storeName, values] of Object.entries(imported.writtenValues)) {
                Object.assign((actual.stores[storeName] ||= {}), values);
            }
            applied = await phase('serialize-committed', () => stringifyPayloadSliced(actual));
        }
        const folded = new Set(merged.map((entry) => baselineId(entry.store, entry.key)));
        const writtenWholeKeys = [];
        for (const [storeName, keys] of Object.entries(imported.writtenKeys ?? payloadKeys)) {
            for (const key of keys) {
                if (!folded.has(baselineId(storeName, key))) writtenWholeKeys.push({ store: storeName, key });
            }
        }
        let { failed, complete } = imported;
        if (blockedStores.size) {
            failed = [
                ...(failed || []),
                ...[...blockedStores].map(([store, count]) => ({ store, expected: count, written: 0 })),
            ];
            complete = false;
        }
        // Only where the snapshots that push them out landed, and past the
        // latch the import (or an earlier pull) set: they are part of this restore
        const landedShort = new Set((failed || []).map((entry) => entry.store));
        /** Displaced keys whose delete did not land, as a short write would report them */
        const undeleted = [];
        // An earlier pull's failed deletes first: by now each such key looks like this device's
        // own drop, so the next pull would never judge it displaced again
        const retry = [...pendingDisplacedDeletes.values()].filter(
            ({ store, key }) => !displaced.some((entry) => entry.store === store && entry.key === key)
        );
        /** Displaced keys whose delete landed, by store, for the pull announcement */
        const deletedKeys = {};
        for (const { store, key } of [...retry, ...displaced]) {
            if (landedShort.has(store)) continue;
            const deleted = await storage.delete(key, store, { bypassRestoreLatch: true });
            // `storage.delete` answers false for a delete that did not land. A key left behind is
            // no longer judged by the next pull (it is this device's own drop by then), so the
            // pull must not be recorded as complete or the delete is never retried
            if (deleted === false) {
                undeleted.push({ store, key, expected: 1, written: 0 });
                pendingDisplacedDeletes.set(`${store}\u0000${key}`, { store, key });
            } else {
                pendingDisplacedDeletes.delete(`${store}\u0000${key}`);
                (deletedKeys[store] ||= []).push(key);
            }
        }
        if (undeleted.length > 0) {
            console.error('[Sync] Could not delete keys the download pushed out of their window:', undeleted);
            failed = [...(failed || []), ...undeleted];
            complete = false;
        }
        // The records were forgotten because the maps were about to land. A
        // settings store that did not land kept its old maps, which still match
        // the old records — one aborted transaction takes every key with it
        if ((failed || []).some((entry) => entry.store === SETTINGS_STORE)) {
            await restoreMigrationRecords(migrationRecords);
        }
        // Announced once the hold below has ended, not here: a write a live-safe record queued during the pull is
        // not latched, so the final `endRestore` lands it after the import, and a listener re-reading before
        // that would show (and later write back) a value storage no longer holds
        announcement = { written: imported.writtenKeys ?? payloadKeys, deleted: deletedKeys };
        result = {
            restored,
            expected,
            failed,
            complete,
            merged,
            mergeFailed,
            mergeHeld,
            unchanged,
            writtenWholeKeys,
            latched,
            latchedKeys,
            deleted: deletedKeys,
            exportedAt: payload?.exportedAt ?? null,
            applied,
        };
    } catch (error) {
        // Stopped before anything was imported (a store that could not be read whole, a fold that threw):
        // the maps the records were forgotten for never landed, so the records go back as they were
        if (!importStarted) await restoreMigrationRecords(migrationRecords);
        throw error;
    } finally {
        // `importEverything` ends the hold itself on its way out; this covers
        // a throw between the flush above and reaching it, which would
        // otherwise leave every debounced write in the script held until the
        // unload flush. Ending an already-ended hold is a no-op.
        await storage.endRestore?.();
    }
    // The records that took the pull under a running page re-read what it wrote
    if (announcement) {
        await phase('announce', async () => {
            await settlePendingWrites();
            announceSyncPullApplied(announcement.written, announcement.deleted);
        });
    }
    return result;
}

/** Flushes tried before the announcement goes out regardless; a latched or failing write stays queued by design */
const MAX_SETTLE_FLUSHES = 5;

/**
 * Flush until storage reports nothing outstanding. `endRestore` flushes once, and a write a live-safe record
 * debounced while that flush ran is still queued behind its timer — a listener re-reading on the announcement
 * would see (and later write back) the old stored value.
 * @returns {Promise<void>}
 */
async function settlePendingWrites() {
    try {
        for (let attempt = 0; attempt < MAX_SETTLE_FLUSHES; attempt += 1) {
            if (!(storage.pendingWriteCount?.() > 0)) return;
            await storage.flushAll?.();
        }
    } catch (error) {
        console.error('[Sync] Settling writes before the pull announcement failed:', error);
    }
}

/**
 * Where `core/settings-storage.js` keeps the key-migration records — the
 * per-map `settings_key_migrations_applied_<map>` and the legacy
 * `settings_key_migrations_v1`/`_v2` flags all share it.
 */
const MIGRATION_RECORD_PREFIX = 'settings_key_migrations_';

/**
 * The settings map a key-migration record describes: `settings_key_migrations_applied_<map>` and the legacy
 * `settings_key_migrations_v1_<map>` / `_v2_<map>` flags (see `_clearKeyMigrationState`).
 * @param {string} recordKey - A key under {@link MIGRATION_RECORD_PREFIX}
 * @returns {string|null} The map's storage key, or null for a record tied to no map
 */
function mapKeyOfRecord(recordKey) {
    const at = recordKey.indexOf('script_settingsMap', MIGRATION_RECORD_PREFIX.length);
    return at === -1 ? null : recordKey.slice(at);
}

/**
 * Put back the key-migration records a pull forgot, when the settings maps
 * they were forgotten for did not land.
 *
 * A record goes back only when it is absent and its map is exactly as this pull read it before forgetting it,
 * checked and written in one transaction. A record still stored is unchanged or newer (a session that took
 * over, another tab). A map that changed since was landed by something else — the pull that replaced this one,
 * which forgot the same record on purpose so the next load reconciles that map — and its record stays forgotten:
 * a migration that runs again on a map already in the new shape mostly finds nothing to do, while one skipped
 * leaves a map in an older build's shape read as if it were current. A record tied to no map goes back when absent.
 *
 * Written with `bypassRestoreLatch`, because a restore may already have latched the settings store. A failure
 * here is logged, not thrown: the pull has already failed, and its own error is the one to report.
 *
 * @param {{records: Record<string, *>, maps: Record<string, *>}|null} snapshot - The records as they were and
 *   their maps as read then, or null when none were touched
 * @returns {Promise<boolean>} Whether the check-and-restore committed
 */
async function restoreMigrationRecords(snapshot) {
    const records = snapshot?.records;
    if (!records || Object.keys(records).length === 0) return true;
    const pairs = Object.keys(records).map((key) => [key, mapKeyOfRecord(key)]);
    const keys = [...new Set(pairs.flat().filter(Boolean))];
    const restore = (values) => {
        const back = {};
        for (const [record, mapKey] of pairs) {
            if (values[record] != null) continue;
            if (mapKey && stableStringify(values[mapKey]) !== stableStringify(snapshot.maps[mapKey])) continue;
            back[record] = records[record];
        }
        return Object.keys(back).length > 0 ? back : undefined;
    };
    // An aborted transaction answers null; one retry covers a transient abort, and a second failure is said
    // plainly because the next load would re-run those migrations over the player's settings
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            if (await storage.updateMany(SETTINGS_STORE, keys, restore, { bypassRestoreLatch: true })) return true;
        } catch (error) {
            console.error('[Sync] Could not put the settings migration records back after a failed pull:', error);
        }
    }
    console.error(
        '[Sync] The settings migration records could not be restored after a failed pull; the next load may ' +
            're-run settings migrations. Keys:',
        Object.keys(records)
    );
    return false;
}

/**
 * Refuse a payload `importEverything` would refuse, before anything is written.
 *
 * `importEverything` validates the format and every store's shape before its
 * first write — but `applyPayload` writes before it gets there: it forgets the
 * key-migration record of every settings map the payload carries
 * (`reconcileKeyMigrationState`), on the understanding that those maps are
 * about to land. A payload the import then rejects — a newer build's
 * `formatVersion`, a store that is not a keyed object — left the local maps
 * where they were with their records gone, and the next load replayed the
 * reconciling migrations over choices the player had since made by hand.
 *
 * @param {*} payload - Parsed payload text
 * @returns {void}
 * @throws {Error} When the payload is not one this build can apply
 */
function assertApplicable(payload) {
    if (!payload || typeof payload !== 'object' || payload.formatVersion !== FORMAT_VERSION) {
        throw new GistError(
            'parse',
            `The sync gist holds data in format ${payload?.formatVersion ?? 'none'}; this build reads ` +
                `${FORMAT_VERSION}. Update Toollennium on this device, or push from one whose data is good.`
        );
    }
    const isRecordMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isRecordMap(payload.stores)) throw new GistError('parse', 'The downloaded payload has no stores to apply.');
    for (const [storeName, entries] of Object.entries(payload.stores)) {
        if (!isRecordMap(entries)) {
            throw new GistError('parse', `The downloaded payload's ${storeName} store is not a keyed object.`);
        }
    }
}

/**
 * Remove anything the incoming payload carries that is not Toolasha's.
 *
 * Gists written before the ownership registry existed hold another script's
 * whole object stores and its keys inside `settings`, and older builds will go
 * on writing such payloads for as long as they are installed — so a pull has to
 * cope with them, not merely stop producing them.
 *
 * Removed from the payload, never deleted from storage. `importEverything`
 * writes the keys a payload names and touches nothing else, so a key dropped
 * here keeps whatever value this device already had, which is the only correct
 * answer for a record this script does not own. Deleting them would be this
 * script reaching into another's data on the strength of a download.
 *
 * @param {{stores?: Record<string, Record<string, *>>}} payload - Parsed payload, mutated in place
 * @returns {boolean} Whether anything was removed, so the caller knows the text
 *   it downloaded no longer describes what it is about to apply
 */
function dropUnownedFromPayload(payload) {
    const stores = payload?.stores;
    if (!stores || typeof stores !== 'object') return false;

    let dropped = false;
    for (const storeName of Object.keys(stores)) {
        if (!isSyncedStore(storeName)) {
            delete stores[storeName];
            dropped = true;
            continue;
        }
        const entries = stores[storeName];
        // A store this script owns in the wrong shape is left as it came, for
        // assertApplicable to refuse: filtering an array's indices as foreign keys
        // would turn it into an empty map that passes and applies nothing
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
        const { owned } = partitionOwnedKeys(storeName, entries);
        if (owned !== entries) {
            stores[storeName] = owned;
            dropped = true;
        }
    }
    return dropped;
}

/**
 * Whether a pull drops this device's own stamp for a device-local setting after all.
 *
 * Split layout on: 3.97 synced `sync_splitGist` with its stamp, so an "on" stamp may be another device's choice, and
 * kept it writes split over a chunk gist older builds cannot read; dropped, the device follows the gist (#1266).
 * @param {string} settingId - A {@link LOCAL_ONLY_SETTING_IDS} id
 * @param {*} localEntry - This device's map entry for it
 * @returns {boolean} True when the stamp is not kept
 */
function dropsKeptLocalStamp(settingId, localEntry) {
    return settingId === 'sync_splitGist' && localEntry?.isTrue === true;
}

/**
 * Fold an incoming settings map onto this device's, entry by entry, and the
 * two stamps records with it.
 *
 * A settings map is a per-setting structure, not one record: taking the
 * incoming map whole meant every setting the *local* map had and the incoming
 * one did not was erased. That is not "the remote's choice wins" — the remote
 * expressed no choice. It happens whenever the two devices are on different
 * builds (the newer one's settings are simply absent from the older one's
 * saved map, which is written whole from whatever schema wrote it), and the
 * erased entries came back as shipped defaults on the next load, so settings
 * the player had turned off turned themselves back on after a pull. So the
 * entries the payload says nothing about are always kept.
 *
 * A setting both sides have goes to the download on a pull someone asked for —
 * the whole of what the conflict dialog promises about settings — and to the
 * newer change on an automatic one (`byStamp`, see {@link localStampWins}).
 * Each kept value keeps its own side's stamp, so the record stays a true
 * account of where every value came from and when.
 *
 * {@link LOCAL_ONLY_SETTING_IDS} are the one exception in the other direction:
 * they were stripped before upload, so an incoming map either lacks them or was
 * written by a build that did not strip them — some other device's token, or
 * some other machine's core count. This device's own value wins, and where it
 * has none the id is dropped rather than taken, so a stale payload cannot plant
 * one. That is not the usual "the payload said nothing, so keep what is here":
 * here the payload may well have said something, and it is not entitled to.
 * The incoming stamps for those ids are always dropped. This device's own stamp
 * for one is kept only on a fold that lands locally (`keepLocalOnlyStamps`) and
 * only beside the local value it describes: the split-layout choice is read off
 * that stamp (sync-manager `_writeLayout`), and a pull that dropped it made the
 * device follow the gist's layout over the player's choice. An upload's fold
 * never keeps one, whatever its local side holds.
 *
 * @param {*} localValue - The settings map already on this device
 * @param {*} incomingValue - The settings map from the payload
 * @param {Record<string, *>|null} localStamps - This device's stamps for the map
 * @param {Record<string, *>|null} incomingStamps - The payload's stamps for it
 * @param {boolean} byStamp - Decide a setting both sides have by its stamps rather than for the download
 * @param {boolean} [keepLocalOnlyStamps=false] - Keep this device's stamps for its own device-local values
 * @returns {{value: *, stamps: Record<string, *>|null}} The merged map, in whatever form the incoming value
 *   used, and the stamps of the values kept (null when neither side had any)
 */
function foldSettingsMap(localValue, incomingValue, localStamps, incomingStamps, byStamp, keepLocalOnlyStamps = false) {
    const wasString = typeof incomingValue === 'string';
    const parse = (value) => {
        if (typeof value !== 'string') return value;
        try {
            return JSON.parse(value);
        } catch {
            return null;
        }
    };

    const incoming = parse(incomingValue);
    const parsedLocal = parse(localValue);
    const local = parsedLocal && typeof parsedLocal === 'object' ? parsedLocal : null;
    if (!incoming || typeof incoming !== 'object') return { value: incomingValue, stamps: localStamps };

    const merged = local ? { ...local, ...incoming } : { ...incoming };
    const stamps = {};
    for (const settingId of Object.keys(merged)) {
        const inLocal = Boolean(local) && Object.hasOwn(local, settingId);
        const inIncoming = Object.hasOwn(incoming, settingId);
        const keepLocal =
            inLocal &&
            (!inIncoming || (byStamp && localStampWins(localStamps?.[settingId], incomingStamps?.[settingId])));
        const from = keepLocal ? localStamps : incomingStamps;
        if (keepLocal) merged[settingId] = local[settingId];
        if (from?.[settingId] !== undefined) stamps[settingId] = from[settingId];
        else delete stamps[settingId];
    }
    for (const settingId of LOCAL_ONLY_SETTING_IDS) {
        delete stamps[settingId];
        if (local && local[settingId] !== undefined) {
            merged[settingId] = local[settingId];
            if (
                keepLocalOnlyStamps &&
                localStamps?.[settingId] !== undefined &&
                !dropsKeptLocalStamp(settingId, local[settingId])
            ) {
                stamps[settingId] = localStamps[settingId];
            }
        } else {
            delete merged[settingId];
        }
    }

    const hadStamps = Boolean(localStamps || incomingStamps);
    return { value: wasString ? JSON.stringify(merged) : merged, stamps: hadStamps ? stamps : null };
}

/**
 * For an upload over a gist that holds a map and no stamps record for it (an older build pushed it): a setting
 * both sides hold with the same value keeps this device's stamp. The fold takes an unstamped value over a
 * default's `fill` or `pin` stamp, which for equal values only loses the word that nobody chose it, and the
 * default then beats another device's unstamped choice.
 *
 * Only with no record at all. A gist with one that leaves this setting out says it is unstamped on purpose, and
 * stamping it again would trade the two forms between devices for ever.
 * @param {Record<string, *>} stamps - The folded stamps, added to
 * @param {*} localValue - This device's map
 * @param {*} incomingValue - The gist's map
 * @param {Record<string, *>|null} localStamps - This device's stamps for it
 */
function keepStampsOfEqualValues(stamps, localValue, incomingValue, localStamps) {
    const local = settingsMapObject(localValue);
    const incoming = settingsMapObject(incomingValue);
    if (!local || !incoming || !localStamps) return;
    for (const [id, stamp] of Object.entries(localStamps)) {
        if (Object.hasOwn(stamps, id) || LOCAL_ONLY_SETTING_IDS.includes(id)) continue;
        if (!Object.hasOwn(local, id) || !Object.hasOwn(incoming, id)) continue;
        if (stableStringify(local[id]) === stableStringify(incoming[id])) stamps[id] = stamp;
    }
}

/**
 * A settings map as an object, whether stored as one or as JSON text.
 * @param {*} value - A stored or folded map
 * @returns {Object|null} The map, or null when it is not one
 */
function settingsMapObject(value) {
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            return null;
        }
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/**
 * Ids of `stored` whose entry is not what the pull read, so changed after that read.
 * @param {Object} stored - The map or stamps in storage at write time
 * @param {Object|null} read - The same, as the pull read it
 * @returns {string[]} Ids written meanwhile
 */
function idsChangedSince(stored, read) {
    return Object.keys(stored).filter(
        (id) => !read || !Object.hasOwn(read, id) || stableStringify(stored[id]) !== stableStringify(read[id])
    );
}

/**
 * The fold the pull's write of a settings map redoes inside its own transaction.
 *
 * The map is folded from a read made long before the import writes. A setting the player saves in that gap
 * (this tab's, or another's) is then in storage but not in the fold, and the plain write would put the pulled
 * value over it. A save is a read-modify-write of the whole map, so an id whose stored entry is not the one the
 * pull read was changed in the gap and keeps its stored value, which is newer than the download.
 * @param {*} readValue - The map as the pull read it
 * @returns {(stored: *, value: *) => *} A storage fold: `(stored, value)`, `value` being the pull's fold
 */
function settingsMapWriteFold(readValue) {
    const read = settingsMapObject(readValue);
    return (stored, value) => {
        const current = settingsMapObject(stored);
        const folded = settingsMapObject(value);
        if (!current || !folded) return value;
        const next = { ...folded };
        for (const id of idsChangedSince(current, read)) next[id] = current[id];
        return typeof value === 'string' ? JSON.stringify(next) : next;
    };
}

/**
 * The write-time fold of a settings map's stamps: the same rule as {@link settingsMapWriteFold}, so a setting
 * saved in the gap keeps the stamp it was saved with, in the same transaction as its value.
 * @param {Object|null} readStampsValue - The stamps as the pull read them
 * @returns {(stored: *, value: *) => *} A storage fold
 */
function settingsStampsWriteFold(readStampsValue) {
    return (stored, value) => {
        const current = settingsMapObject(stored);
        const folded = settingsMapObject(value);
        if (!current || !folded) return value;
        const next = { ...folded };
        for (const id of idsChangedSince(current, readStampsValue)) next[id] = current[id];
        return typeof value === 'string' ? JSON.stringify(next) : next;
    };
}

/**
 * The import's folds with the settings store's write-time folds added.
 * @param {Record<string, Record<string, Function>>} folds - The registered records' folds, by store
 * @param {Record<string, Function>} settingsFolds - The settings maps' folds, by key
 * @returns {Record<string, Record<string, Function>>} Both
 */
function withSettingsFolds(folds, settingsFolds) {
    if (Object.keys(settingsFolds).length === 0) return folds;
    return { ...folds, [SETTINGS_STORE]: { ...(folds?.[SETTINGS_STORE] || {}), ...settingsFolds } };
}

/**
 * Handed to a registered merge as its third argument when the fold builds an
 * upload rather than a local apply.
 *
 * A merge may cap what it keeps by this device's own settings (the labyrinth
 * room log keeps the player's chosen number of sessions). That is right for
 * local storage and wrong for the gist: a device set to keep 20 would upload
 * 20 and delete the other device's 480 from the gist. A merge that caps by
 * live local config skips the cap when it sees `forUpload`, and says so with
 * `wantsContext`; the registry drops this argument for every other merge. A
 * merge with a build-wide constant cap folds the same on every device and needs
 * nothing.
 */
const UPLOAD_CONTEXT = Object.freeze({ forUpload: true });

/**
 * Carry a retired key's entries in the keys its owner would move them into
 * (a registration's `split`), and drop the retired key itself.
 *
 * A chunked history's legacy single-array key is split into records and
 * deleted on its first read. A device that has done so no longer holds it, so
 * a pull wrote the gist's copy back whole, the next read split and deleted it
 * again, and the upload — which keeps every key only the gist holds — never
 * took it out of the gist: the same key landed on every pull. Folded into the
 * record keys here, every entry it holds still arrives, by the same union the
 * records always take.
 *
 * Nothing changes unless every target key has a registered merge: a split that
 * cannot be carried faithfully leaves the key to land as it did before.
 *
 * @param {string} storeName - Object store
 * @param {Object} entries - That store's entries; mutated in place
 * @param {string} key - The retired key
 * @returns {boolean} Whether the key was split
 */
function splitRetiredKey(storeName, entries, key) {
    const registration = mergeForKey(storeName, key);
    if (!registration?.split) return false;
    let pieces;
    try {
        pieces = registration.split(key, entries[key]);
    } catch (error) {
        console.error(`[Sync] Splitting ${storeName}/${key} failed; carrying it whole:`, error);
        return false;
    }
    if (!pieces || typeof pieces !== 'object') return false;
    const folded = {};
    try {
        for (const [target, piece] of Object.entries(pieces)) {
            const owner = mergeForKey(storeName, target);
            if (!owner || owner === registration || !Array.isArray(piece)) return false;
            folded[target] = Object.hasOwn(entries, target)
                ? owner.merge(entries[target], piece, UPLOAD_CONTEXT)
                : piece;
        }
    } catch (error) {
        console.error(`[Sync] Folding ${storeName}/${key} into its records failed; carrying it whole:`, error);
        return false;
    }
    Object.assign(entries, folded);
    delete entries[key];
    return true;
}

/**
 * Whether a key is written whole by sync — neither a settings map (merged per
 * setting), nor a settings map's stamps, nor a key with a registered merge.
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @returns {boolean} True for a whole-value key
 */
function isWholeKey(storeName, key) {
    return !isSettingsMapKey(storeName, key) && !mergeForKey(storeName, key);
}

/**
 * Whether a key is a settings map or a map's stamps — the keys merged per
 * setting, and the only ones the baseline does not cover.
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @returns {boolean} True for a settings map or its stamps
 */
function isSettingsMapKey(storeName, key) {
    return (
        storeName === SETTINGS_STORE && (key.startsWith('script_settingsMap') || key.startsWith(SETTING_STAMPS_PREFIX))
    );
}

/** One whole-value key's baseline id: store and key, joined by a character neither can hold */
const baselineId = (storeName, key) => `${storeName}\u0000${key}`;

/**
 * The `keepLocal` option as a test of one key: every key for `true`, the listed ones for `[store, key]` pairs
 * (a folded restore's, see sync-manager `UNRAISED_KEYS`), none otherwise.
 * @param {boolean|Array<[string, string]>|null|undefined} option - The option
 * @returns {((storeName: string, key: string) => boolean)|null} The test, or null when it keeps nothing
 */
function localKeeper(option) {
    if (Array.isArray(option)) {
        const ids = new Set(
            option.filter((pair) => Array.isArray(pair)).map(([storeName, key]) => baselineId(storeName, key))
        );
        return ids.size ? (storeName, key) => ids.has(baselineId(storeName, key)) : null;
    }
    return option === true ? () => true : null;
}

/** A value's fingerprint for the baseline, the same whatever order its object keys were written in */
const valueHash = (value) => hashPayload(stableStringify(value));

/**
 * Fingerprint every key in a payload but the settings maps: the baseline a
 * later merge compares against.
 *
 * "Which side changed it?" has to be asked of a common ancestor, and this is a
 * cheap one: after every exchange, each key's hash as it then stood. A key
 * whose current value still hashes to its baseline has not moved on that side
 * since; the side that did move it wins. With no baseline, or both sides
 * moved, a whole-value key keeps the gist's value, because that is what a
 * pull always did, and a key with a registered merge is folded with the gist
 * as the side that wins what the fold cannot combine.
 *
 * Stored device-local (`toolasha_sync_baseline`), never uploaded.
 *
 * @param {string} text - Payload text
 * @returns {Record<string, string>} Hash by `store\u0000key`
 */
export function wholeKeyHashes(text) {
    return runSteps(wholeKeyHashesSteps(text));
}

/**
 * {@link wholeKeyHashes}, handing the page a frame between keys.
 * @param {string} text - Payload text
 * @returns {Promise<Record<string, string>>} Hash by `store key`
 */
export function wholeKeyHashesSliced(text) {
    return runStepsSliced(wholeKeyHashesSteps(text));
}

/**
 * The body of {@link wholeKeyHashes}, yielding between keys.
 * @param {string} text - Payload text
 * @returns {Generator<void, Record<string, string>>} Steps; returns the hashes
 */
function* wholeKeyHashesSteps(text) {
    const hashes = {};
    let stores;
    try {
        stores = (yield* parsePayloadSteps(text))?.stores || {};
    } catch {
        return hashes;
    }
    for (const [storeName, entries] of Object.entries(stores)) {
        if (!entries || typeof entries !== 'object') continue;
        for (const [key, value] of Object.entries(entries)) {
            yield;
            if (!isSettingsMapKey(storeName, key)) hashes[baselineId(storeName, key)] = valueHash(value);
        }
    }
    return hashes;
}

/**
 * Which of two values of one whole-value key to keep.
 * @param {string} id - Its baseline id
 * @param {*} mine - This side's value
 * @param {*} theirs - The other side's value (the gist's, or the download)
 * @param {Record<string, string>|null} baseline - Hashes at the last exchange
 * @returns {boolean} True to keep `mine`
 */
function keepMine(id, mine, theirs, baseline, { allowRestored = false, storeName = null, key = null } = {}) {
    // A full-backup restore made the keys it wrote a choice made now, whatever
    // the last exchange was (see RESTORED_BASELINE) — those keys, and no others
    if (allowRestored && restoredKey(baseline?.[RESTORED_BASELINE], storeName, key)) {
        return valueHash(mine) !== valueHash(theirs);
    }
    const was = readBaselineEntry(baseline?.[id]);
    if (!was) return false;
    // The gist's side unmoved since the exchange, and this side moved since
    return valueHash(theirs) === was.gist && valueHash(mine) !== was.local;
}

/** Each restore marker's key lists as sets, built once per marker */
const restoredKeySets = new WeakMap();

/**
 * Whether a restore wrote this key.
 *
 * Only a key the backup actually held counts. A store the restore landed can
 * still hold keys the backup never had — created after it was taken — and
 * those were left exactly as they were, so they are no more this device's
 * choice than before the restore; a merge must weigh them as usual.
 *
 * A marker from before restores were recorded per key (a bare time, or
 * `{at, stores}`) cannot say which keys were written, so it counts for none.
 *
 * @param {*} marker - The baseline's RESTORED_BASELINE entry: `{at, keys: {store: [key]}}`
 * @param {string|null} storeName - The key's store
 * @param {string|null} key - The key
 * @returns {boolean} True when the restore wrote that key
 */
function restoredKey(marker, storeName, key) {
    if (!marker || typeof marker !== 'object' || !marker.keys || typeof marker.keys !== 'object') return false;
    let sets = restoredKeySets.get(marker);
    if (!sets) {
        sets = new Map();
        for (const [store, keys] of Object.entries(marker.keys)) {
            if (Array.isArray(keys)) sets.set(store, new Set(keys));
        }
        restoredKeySets.set(marker, sets);
    }
    return Boolean(sets.get(storeName)?.has(key));
}

/**
 * One key's baseline entry as its two halves: what the gist held after the
 * exchange, and what this device held. They are one hash — stored as a plain
 * string — after every exchange but a merged upload, where the gist can take
 * a value this device has not applied yet.
 * @param {*} entry - A stored entry
 * @returns {{gist: string, local: string|null}|null} The halves, or null when there is none
 */
function readBaselineEntry(entry) {
    if (typeof entry === 'string' && entry) return { gist: entry, local: entry };
    if (entry && typeof entry === 'object' && typeof entry.gist === 'string') {
        return { gist: entry.gist, local: typeof entry.local === 'string' ? entry.local : null };
    }
    return null;
}

/**
 * The baseline a merged upload leaves: per key, what the gist now holds (the
 * merge's winner) beside what this device holds.
 *
 * Both halves are needed, and for opposite questions. "Did this device change
 * the key since?" is asked of its own value: recording only the uploaded
 * winner made a key the gist won look locally edited at the next startup
 * pull, which then kept the stale local value. "Did the gist change it
 * since?" is asked of the gist's value: recording only the local value made
 * a key the gist won look moved on the gist's side forever, so an edit made
 * here after the merge lost to it at the next push.
 *
 * @param {string} uploadedText - The merged payload that went up
 * @param {string} localText - This device's payload it was built from
 * @returns {Record<string, string|{gist: string, local: string|null}>} The baseline
 */
export function exchangeBaseline(uploadedText, localText) {
    return baselineFrom(wholeKeyHashes(uploadedText), wholeKeyHashes(localText));
}

/**
 * {@link exchangeBaseline}, handing the page a frame between keys: the same baseline.
 * @param {string} uploadedText - The payload the gist now holds
 * @param {string} localText - This device's payload
 * @returns {Promise<Record<string, string|{gist: string, local: string|null}>>} The baseline
 */
export async function exchangeBaselineSliced(uploadedText, localText) {
    const gist = await wholeKeyHashesSliced(uploadedText);
    return baselineFrom(gist, await wholeKeyHashesSliced(localText));
}

/**
 * The baseline from both sides' hashes (see {@link exchangeBaseline}).
 * @param {Record<string, string>} gist - Hashes of what the gist holds
 * @param {Record<string, string>} local - Hashes of what this device holds
 * @returns {Record<string, string|{gist: string, local: string|null}>} The baseline
 */
function baselineFrom(gist, local) {
    const baseline = {};
    for (const [id, hash] of Object.entries(gist)) {
        baseline[id] = local[id] === hash ? hash : { gist: hash, local: local[id] ?? null };
    }
    return baseline;
}

/**
 * Whether a plain push of this device's payload could drop history the gist
 * holds: a key with a registered merge whose value here is no longer the one
 * the gist held at the last exchange (or that this device no longer has).
 *
 * A plain push replaces the gist with this device's copy, and a registered
 * history here can be trimmed to this device's own retention — a device
 * keeping 20 sessions, after a startup pull of a gist holding 500, would
 * upload its 20. Only a value still hashing to the gist side of the baseline
 * proves the gist holds nothing this copy lacks; a hash cannot tell an
 * addition from a trim, so any other value counts. A key the baseline does
 * not list was not in the gist at the last exchange, so it cannot drop
 * anything there; a store the payload does not carry at all is one this
 * device's scope does not sync. With no baseline, any registered key counts.
 *
 * @param {string} localText - This device's payload, as `buildPayloadJSON` built it
 * @param {Record<string, string|{gist: string, local: string|null}>|null} baseline - Hashes at the last exchange
 * @returns {boolean} True when the push should merge the gist into its upload first
 */
export function registeredKeysDiverge(localText, baseline) {
    return runSteps(registeredKeysDivergeSteps(localText, baseline));
}

/**
 * {@link registeredKeysDiverge}, handing the page a frame between keys. The text is a string in hand, so
 * nothing written meanwhile can change the answer; a write counts toward the next push (see `sync-dirty.js`).
 * @param {string} localText - This device's payload
 * @param {Record<string, string|{gist: string, local: string|null}>|null} baseline - Hashes at the last exchange
 * @returns {Promise<boolean>} True when the push should merge the gist into its upload first
 */
export function registeredKeysDivergeSliced(localText, baseline) {
    return runStepsSliced(registeredKeysDivergeSteps(localText, baseline));
}

/**
 * The body of {@link registeredKeysDiverge}, yielding between keys.
 * @param {string} localText - This device's payload
 * @param {Record<string, string|{gist: string, local: string|null}>|null} baseline - Hashes at the last exchange
 * @returns {Generator<void, boolean>} Steps; returns the answer
 */
function* registeredKeysDivergeSteps(localText, baseline) {
    let stores;
    try {
        stores = (yield* parsePayloadSteps(localText))?.stores || {};
    } catch {
        return false;
    }
    const hasBaseline = Boolean(baseline && typeof baseline === 'object');
    for (const [storeName, entries] of Object.entries(stores)) {
        if (!entries || typeof entries !== 'object') continue;
        for (const [key, value] of Object.entries(entries)) {
            if (!mergeForKey(storeName, key)) continue;
            if (!hasBaseline) return true;
            yield;
            const was = readBaselineEntry(baseline[baselineId(storeName, key)]);
            if (was && valueHash(value) !== was.gist) return true;
        }
    }
    if (!hasBaseline) return false;
    for (const id of Object.keys(baseline)) {
        if (id === RESTORED_BASELINE) continue;
        const split = id.indexOf('\u0000');
        if (split <= 0) continue;
        const storeName = id.slice(0, split);
        const key = id.slice(split + 1);
        const entries = stores[storeName];
        if (!entries || typeof entries !== 'object' || Object.hasOwn(entries, key)) continue;
        if (mergeForKey(storeName, key) && readBaselineEntry(baseline[id])) return true;
    }
    return false;
}

/**
 * The baseline entry a full-backup restore adds: the keys it wrote, per
 * store (`{at, keys: {store: [key]}}`), each of which the next merge takes as
 * this device's newer copy, so it neither reverts the restore nor counts it
 * as unmoved. A key with a registered merge is still folded — a restore must not
 * drop entries the other device recorded. Replaced by the next exchange's
 * real baseline.
 */
export const RESTORED_BASELINE = '\u0000restoredAt';

/**
 * Stamp every setting a full-backup restore is about to land as changed now.
 *
 * A backup's stamps are as old as the backup (or absent, from an older
 * build), so the gist's newer stamps would take every setting back at the
 * next merge and silently undo the restore. Restoring is a choice made now,
 * exactly as importing a settings file is, and is stamped the same way.
 *
 * @param {{stores?: Object}} payload - The backup, mutated in place
 * @param {number} [now] - The time to stamp
 * @returns {void}
 */
export function restampRestoredSettings(payload, now = Date.now()) {
    const settings = payload?.stores?.[SETTINGS_STORE];
    if (!settings || typeof settings !== 'object') return;
    for (const [key, value] of Object.entries(settings)) {
        // A restored tab is newer than any deletion the gist still carries for it (see restored-tab-config.js)
        if (isTabConfigKey(key)) {
            settings[key] = restampRestoredTabConfig(value, now);
            continue;
        }
        // So are restored goals, watchlist rows and saved layouts (see restored-curated-records.js)
        if (isRestampedRecordKey(key)) {
            settings[key] = restampRestoredRecord(key, value, now);
            continue;
        }
        if (!key.startsWith('script_settingsMap')) continue;
        let map = value;
        if (typeof value === 'string') {
            try {
                map = JSON.parse(value);
            } catch {
                continue;
            }
        }
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
        const stamps = {};
        // Device-local ids (the split sync layout among them) get no stamp: a restore never chooses them
        for (const settingId of Object.keys(map)) {
            if (!LOCAL_ONLY_SETTING_IDS.includes(settingId)) stamps[settingId] = { at: now, seq: null };
        }
        settings[`${SETTING_STAMPS_PREFIX}${key}`] = stamps;
    }
}

/**
 * A key's value as the "already the same" test compares it, applied to this device's copy and the fold's alike.
 *
 * A settings map's stamps keep the stamps of the device-local settings (the token, the thread counts, the split
 * layout) on the device that changed them. The fold keeps them only beside a local value, so a stamps record
 * holding one for a value it no longer has never equals its fold, and the first pull after such a change rewrote
 * the record and asked for a reload once. Compared without them on both sides, a pull that changes nothing else
 * writes nothing.
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @param {*} value - This device's stored value
 * @returns {*} The value to compare the fold's result against
 */
function comparableLocalValue(storeName, key, value) {
    if (storeName !== SETTINGS_STORE || !key.startsWith(SETTING_STAMPS_PREFIX)) return value;
    const stamps = readStamps(value);
    if (!stamps) return value;
    for (const settingId of LOCAL_ONLY_SETTING_IDS) delete stamps[settingId];
    return stamps;
}

/**
 * Weigh a download against this device's stores, one store read at a time, so
 * no more than one store's local copy is held at once.
 *
 * With a baseline — the startup pull's half of the whole-value rule — each key
 * this device moved since the last exchange while the gist's copy did not is
 * dropped from the download, so the import leaves this device's newer value
 * where it is.
 *
 * Keys a retention rule puts outside its owner's window, judged over the
 * download's keys and this device's together, are dropped from the download
 * (see `registerSyncRetention`): a snapshot this device pruned is not written
 * back, and neither is an older one the window no longer has room for.
 * After the baseline rule, an index rule drops each download key the index in
 * force does not name — the download's index when it is still in the write,
 * else this device's — without ever deleting a local key for it.
 *
 * Then each remaining key this device already holds with the same value is
 * noted (compared with object keys sorted, as `addsToRemote` compares), for
 * {@link dropUnchangedKeys} to leave out. A record and its tombstones are kept
 * together whenever either moved (see `tombstoneCompanionKey`), so the restore
 * still reconciles the pair. A store that cannot be read is noted as having
 * nothing the same: an import that writes an identical value is the old
 * behavior, never a loss.
 *
 * @param {Object} payload - Parsed payload, after every fold; mutated in place by the baseline rule
 * A folded record is also the same when its fold came out as the copy it was
 * built on (`foldsSame`, from `mergeLocalHistories`), whatever the read here
 * finds: another tab may have saved a newer copy since, and that is not one
 * for the fold to replace.
 *
 * @param {Record<string, string>|null} baseline - Hashes at the last exchange, or null outside merge mode
 * @param {Set<string>} [foldsSame] - `baselineId`s of folds that added nothing to their base
 * @param {((storeName: string, key: string) => boolean)|null} [keepLocal=null] - Keep the whole-value keys it
 *   answers yes for, whatever the baseline says
 *   (a stale copy from a build that does not raise the counter, see `applyPayload`)
 * @returns {Promise<{sameByStore: Map<string, Set<string>>, retentionDropped: boolean,
 *   displaced: Array<{store: string, key: string}>, tombstoneBase: Record<string, Record<string, *>>}>} Per store,
 *   the keys that hold this device's value already; whether a retention rule took any key out of the download;
 *   local keys the download pushed out of a window; and, per store read whole, this device's tombstones for the
 *   records the download carries, as read here (null: none stored), for the import's write-time fold
 */
async function weighAgainstLocal(payload, baseline, foldsSame = new Set(), keepLocal = null) {
    const slice = createSlicer();
    const sameByStore = new Map();
    let retentionDropped = false;
    const displaced = [];
    /** Per store, this device's tombstone keys as read here (null: nothing stored) */
    const tombstoneBase = {};
    const dropOutsideRetention = (storeName, entries, localKeys, localValues = {}) => {
        const ownDrops = new Set(retentionDrops(storeName, localKeys));
        // Value-aware rules (a key superseded by what else is in play) read the download's copy, else this device's
        const valueOf = (key) => (Object.hasOwn(entries, key) ? entries[key] : localValues[key]);
        const inPlay = [...Object.keys(entries), ...localKeys];
        /** The drops a pull may delete locally for: not a rule whose owner removes its own copy (`displaces`) */
        let displacing = null;
        for (const key of retentionDrops(storeName, inPlay, undefined, { supersedeValueOf: valueOf })) {
            if (!Object.hasOwn(entries, key)) {
                // Pushed out of the window by what the download brings: the
                // import only puts keys, so it is deleted here. One this device
                // would drop by itself is left to its owner's own pruning
                displacing ??= retentionDrops(storeName, inPlay, undefined, {
                    supersedeValueOf: valueOf,
                    displacingOnly: true,
                });
                if (displacing.has(key) && !ownDrops.has(key) && !retentionKeepsLocal(storeName, key))
                    displaced.push({ store: storeName, key });
                continue;
            }
            delete entries[key];
            retentionDropped = true;
        }
    };
    // Index rules, once the baseline rule has decided which index lands: the
    // download's when it is still in the write, else this device's. A body
    // that index does not name is not written. Never a delete here (never
    // `displaced`): a local body the gist's index leaves out may be one
    // another tab has written and not yet listed, and its owner sweeps its
    // own orphans
    const dropOutsideIndex = (storeName, entries, localValues) => {
        const valueOf = (key) => (Object.hasOwn(entries, key) ? entries[key] : localValues[key]);
        for (const key of retentionDrops(storeName, Object.keys(entries), valueOf, { indexOnly: true })) {
            delete entries[key];
            retentionDropped = true;
        }
    };
    for (const [storeName, entries] of Object.entries(payload?.stores || {})) {
        if (!entries || typeof entries !== 'object') continue;
        await slice();
        // Before the baseline rule removes any: a companion it kept as this
        // device's is not one the download lacked
        const carried = new Set(Object.keys(entries));
        let local;
        try {
            // A short read throws: weighed against it, the baseline rule would take every missing key as
            // one this device never held and let the download overwrite it
            local = await readWholeStore(storeName);
            await slice();
        } catch (error) {
            // The baseline rule always needed this read; only the comparison is optional. Without a
            // baseline (a pull someone asked for, or a merge with no exchange on record) `keepMine` never
            // runs and the download takes every whole key it names anyway, so
            // writing all of it loses nothing the read would have kept: identical keys are rewritten, and
            // no local key is deleted for falling out of a window
            if (baseline || keepLocal) throw error;
            console.warn(`[Sync] Could not read ${storeName} to compare; writing all of it:`, error);
            if (!Array.isArray(entries)) {
                dropOutsideRetention(storeName, entries, []);
                dropOutsideIndex(storeName, entries, {});
                // A record with tombstones beside it lands with them, as below; nothing here can weigh the pair
                const folded = Object.keys(entries).filter(
                    (key) => foldsSame.has(baselineId(storeName, key)) && !tombstoneCompanionKey(storeName, key)
                );
                if (folded.length > 0) sameByStore.set(storeName, new Set(folded));
            }
            continue;
        }
        // This device's tombstones as the write is decided on them: the import's write-time fold keeps what
        // another tab adds or clears after this read (see `importEverything`'s `tombstoneBase`)
        if (!Array.isArray(entries) && local && typeof local === 'object' && !Array.isArray(local)) {
            for (const key of carried) {
                const companion = tombstoneCompanionKey(storeName, key);
                if (!companion) continue;
                const graves = tombstoneCompanionKey(storeName, key, { recordOnly: true }) ? companion : key;
                (tombstoneBase[storeName] ||= {})[graves] = Object.hasOwn(local, graves) ? local[graves] : null;
            }
        }
        if (!Array.isArray(entries)) {
            const localKeys = local && typeof local === 'object' && !Array.isArray(local) ? Object.keys(local) : [];
            dropOutsideRetention(storeName, entries, localKeys, local);
        }
        if (baseline || keepLocal) {
            for (const key of Object.keys(entries)) {
                if (!isWholeKey(storeName, key) || !Object.hasOwn(local || {}, key)) continue;
                await slice();
                if (
                    keepLocal?.(storeName, key) ||
                    keepMine(baselineId(storeName, key), local[key], entries[key], baseline, {
                        allowRestored: true,
                        storeName,
                        key,
                    })
                ) {
                    delete entries[key];
                }
            }
        }
        if (!Array.isArray(entries)) {
            const localValues = local && typeof local === 'object' && !Array.isArray(local) ? local : {};
            dropOutsideIndex(storeName, entries, localValues);
        }
        if (!local || typeof local !== 'object' || Array.isArray(entries)) continue;
        const same = new Set();
        for (const key of Object.keys(entries)) {
            if (foldsSame.has(baselineId(storeName, key))) {
                same.add(key);
                continue;
            }
            if (!Object.hasOwn(local, key)) continue;
            await slice();
            if (
                stableStringify(comparableLocalValue(storeName, key, local[key])) ===
                stableStringify(comparableLocalValue(storeName, key, entries[key]))
            ) {
                same.add(key);
            }
        }
        for (const key of Object.keys(entries)) {
            const companion = tombstoneCompanionKey(storeName, key);
            if (!companion) continue;
            if (!same.has(key)) {
                same.delete(companion);
            } else if (
                tombstoneCompanionKey(storeName, key, { recordOnly: true }) &&
                !carried.has(companion) &&
                !addedSinceExchange(baseline, storeName, companion) &&
                // A record whose merge reads its deletions was folded without the ones that hide it, and a pull
                // clears none of them
                !mergeForKey(storeName, key)?.companions &&
                hidesAny(local[companion], entries[key])
            ) {
                // The download carries no tombstones for this record, and this
                // device's would hide some of it: the restore has to see the
                // record to clear them
                same.delete(key);
            }
        }
        if (same.size > 0) sameByStore.set(storeName, same);
    }
    return { sameByStore, retentionDropped, displaced, tombstoneBase };
}

/**
 * Whether a key this device holds is one it created after the last exchange: a
 * merge has a baseline, and the key is not in it. Such tombstones are this
 * device's newer deletions, not ones the gist dropped.
 * @param {Record<string, *>|null} baseline - Hashes at the last exchange, or null outside merge mode
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @returns {boolean} True when the key is newer than the last exchange
 */
function addedSinceExchange(baseline, storeName, key) {
    return Boolean(baseline) && !Object.hasOwn(baseline, baselineId(storeName, key));
}

/**
 * Whether a tombstones map names any id the record holds.
 * @param {*} graves - Tombstones, `{id: at}`
 * @param {*} record - The record, `{id: value}`
 * @returns {boolean} True when some id is in both
 */
function hidesAny(graves, record) {
    if (!graves || typeof graves !== 'object' || !record || typeof record !== 'object') return false;
    return Object.keys(graves).some((id) => Object.hasOwn(record, id));
}

/**
 * Leave out of an import every key {@link weighAgainstLocal} found this device
 * already holds, so a pull writes — and latches until the reload — only what it
 * changes. A pull of what this device already has then writes nothing and asks
 * for no reload.
 *
 * @param {Object} payload - Parsed payload; its stores are mutated in place
 * @param {Map<string, Set<string>>} sameByStore - Per store, the keys to leave out
 * @returns {{unchanged: Record<string, number>, unchangedKeys: Set<string>}} Per store, how many keys were
 *   left out; and those keys, as `baselineId`s
 */
function dropUnchangedKeys(payload, sameByStore) {
    const unchanged = {};
    const unchangedKeys = new Set();
    for (const [storeName, same] of sameByStore) {
        const entries = payload.stores[storeName];
        for (const key of same) {
            delete entries[key];
            unchangedKeys.add(baselineId(storeName, key));
        }
        // The import strips excluded keys (device-local ones) and never counts them as written; a key it
        // would strip is not "already the same", it is not part of the pull at all
        unchanged[storeName] = Object.keys(
            stripExcludedKeys(storeName, Object.fromEntries([...same].map((key) => [key, true])))
        ).length;
    }
    return { unchanged, unchangedKeys };
}

/**
 * Whether cleaning one of the gist's stores took anything out of it.
 *
 * A key gone is a removal. So is a settings map or stamps record that came out
 * different: the redaction drops device-local entries from inside them. Those
 * are compared as data, since a map stored as text is re-serialized whether or
 * not anything left it.
 *
 * @param {Record<string, *>} entries - The store as the gist holds it
 * @param {Record<string, *>} cleaned - The same store after cleaning
 * @returns {boolean} True when the gist holds something the cleaned copy does not
 */
function cleaningRemoved(entries, cleaned) {
    if (cleaned === entries) return false;
    if (Object.keys(cleaned).length !== Object.keys(entries || {}).length) return true;
    const asData = (value) => {
        if (typeof value !== 'string') return value;
        try {
            return JSON.parse(value);
        } catch {
            return value;
        }
    };
    for (const [key, value] of Object.entries(cleaned)) {
        if (value === entries[key]) continue;
        if (stableStringify(asData(value)) !== stableStringify(asData(entries[key]))) return true;
    }
    return false;
}

/**
 * Fold the gist's payload into this device's, in memory, for an automatic push
 * that found the gist ahead of it.
 *
 * Nothing local is written. Applying a payload latches every store it touches
 * until the page reloads (`storage.finishRestore`) and asks for that reload on
 * screen, which is right for a pull and wrong every fifteen minutes on two
 * devices that are both in use. So the union is built here and uploaded; this
 * device takes the other device's changes at its next startup pull.
 *
 * Per key:
 * - settings maps per setting, the later change winning ({@link localStampWins}), each kept value with its
 *   stamp;
 * - a key with a registered merge always folded with it, never taken whole (this device's copy may be trimmed
 *   to its own retention): this device as the base and the gist as the incoming side, so what the fold cannot
 *   combine goes to the gist — every pull folds the same way round, which is what lets two devices settle —
 *   except when the gist's value is still the one this device last exchanged (see {@link wholeKeyHashes}),
 *   when this device's side is the incoming one;
 * - any other key whose gist value is still the one this device last exchanged: this device's value;
 * - otherwise the gist's value;
 * - a key on one side only, kept from that side;
 * - except a key a retention rule puts outside its owner's window, over both sides' keys together (see
 *   `registerSyncRetention`), which is left out — and when the gist held it, the upload is worth sending for that
 *   alone (`dropsFromRemote`), since that is how a key this device pruned leaves the gist.
 *
 * The gist's copy is cleaned the way a pull cleans it first — other scripts'
 * stores and keys, excluded keys, device-local keys and settings — and refused
 * the way a pull refuses it, so a payload from a newer format is never merged
 * into something this build half understands.
 *
 * @param {string} localText - This device's payload, as `buildPayloadJSON` built it
 * @param {string} remoteText - The gist's payload, decrypted
 * A revision fold (`revisionFold`) is the other use: restoring gist revisions
 * other devices pushed, folded oldest first into the newest, with no payload of
 * this device's in it. Two of the rules above are this device's and do not
 * apply there. This device's baseline says nothing about which of two other
 * devices' revisions moved, so none is used: the later revision is always the
 * incoming side, for whole-value keys and registered folds alike. And the scope
 * is the newest revision's (`scope`), on both sides: a Settings-only newest
 * revision must not have older revisions' histories put back, nor an older
 * Settings-only one strip the newest's.
 *
 * @param {Record<string, string>|null} baseline - This device's hashes at its last exchange
 * @param {Object} [options] - Fold options
 * @param {boolean} [options.revisionFold=false] - Fold two gist revisions rather than this device over the gist
 * @param {string|null} [options.scope=null] - For a revision fold, the newest revision's sync scope
 * @param {boolean|Array<[string, string]>} [options.keepLocal=false] - The gist (or, as `[store, key]` pairs,
 *   those keys of it) is a stale copy a build that does not raise the counter
 *   wrote (#1354, see `applyPayload`): this device's value of every whole-value key both hold is kept, and this
 *   device is the side that wins what a fold cannot combine. Histories and settings maps fold as always
 * @param {boolean} [options.cleanGist=false] - A fold may take out of the gist what it proves wrong there: every
 *   device writing it runs a build that will not put it back (`gistCleanable`)
 * @returns {{text: string, remoteAdds: boolean, dropsFromRemote: boolean}} The merged payload; whether it holds
 *   anything this device does not (so its next startup pull has something to take); and whether it leaves out
 *   stores the gist holds that this device's scope does not sync (so it is worth uploading even when it adds
 *   nothing); and `mergeFailed`, the records whose fold threw and so went up as the gist's copy alone (an upload
 *   containing any is not a complete exchange of this device's data)
 * @throws {Error} When the gist's payload is not one this build can apply
 */
export function mergeForUpload(localText, remoteText, baseline, options = {}) {
    return runSteps(mergeForUploadSteps(localText, remoteText, baseline, options));
}

/**
 * {@link mergeForUpload}, handing the page a frame between keys: the same result.
 * @param {string} localText - This device's payload
 * @param {string} remoteText - The gist's payload
 * @param {Record<string, *>|null} baseline - Hashes at the last exchange
 * @param {{revisionFold?: boolean, scope?: string|null, keepLocal?: boolean|Array<[string, string]>, cleanGist?: boolean}} [options] - As for
 *   `mergeForUpload`
 * @returns {Promise<{text: string, remoteAdds: boolean, dropsFromRemote: boolean}>} As `mergeForUpload` answers
 */
export function mergeForUploadSliced(localText, remoteText, baseline, options = {}) {
    return runStepsSliced(mergeForUploadSteps(localText, remoteText, baseline, options));
}

/**
 * The body of {@link mergeForUpload}, yielding between units of work.
 * @param {string} localText - This device's payload
 * @param {string} remoteText - The gist's payload
 * @param {Record<string, *>|null} baseline - Hashes at the last exchange
 * @param {{revisionFold?: boolean, scope?: string|null, keepLocal?: boolean|Array<[string, string]>, cleanGist?: boolean}} [options] - As for
 *   `mergeForUpload`
 * @returns {Generator<void, {text: string, remoteAdds: boolean, dropsFromRemote: boolean}>} Steps; returns the
 *   result
 */
function* mergeForUploadSteps(
    localText,
    remoteText,
    baseline,
    { revisionFold = false, scope = null, keepLocal: keepLocalOption = false, cleanGist = false } = {}
) {
    const keepLocal = revisionFold ? null : localKeeper(keepLocalOption);
    const local = yield* parsePayloadSteps(localText);
    yield;
    const remote = yield* parsePayloadSteps(remoteText);
    yield;
    // Every prefix either side knows another script registered is carried, so
    // the gist's copies of those keys survive an upload from a device that has
    // never run that script (the registry is written back with the result)
    learnPayloadExternalKeys(local);
    learnPayloadExternalKeys(remote);
    const droppedUnowned = dropUnownedFromPayload(remote);
    assertApplicable(remote);
    // A revision fold weighs no baseline of this device's (see above)
    const exchanged = revisionFold ? null : baseline;
    const uploadScope = revisionFold ? (scope ?? remote.syncScope ?? 'settings') : (local?.syncScope ?? 'settings');
    if (revisionFold && uploadScope !== 'everything') {
        for (const storeName of Object.keys(local?.stores || {})) {
            if (storeName !== SETTINGS_STORE) delete local.stores[storeName];
        }
    }
    // The upload carries what this device's scope carries. A device switched
    // to "Settings only" while the gist still holds a full-scope push must not
    // keep re-uploading every history store it no longer syncs — that is the
    // size the switch was made to shed — nor hand them to its next startup.
    // The upload is then smaller than the gist although it adds nothing to it,
    // which `addsToRemote` cannot see: it asks only of what the upload holds.
    // The same goes for whatever the cleaning below takes out of a store the
    // upload keeps — another script's keys, a device-local key or a token an
    // older build uploaded — so those count too, or the gist would keep them
    let dropsFromRemote = droppedUnowned;
    // Records whose fold threw: the gist's copy went up whole, so this device's contribution to them did not
    const mergeFailed = [];
    if (uploadScope !== 'everything') {
        for (const storeName of Object.keys(remote.stores)) {
            if (storeName === SETTINGS_STORE) continue;
            if (Object.keys(remote.stores[storeName] || {}).length) dropsFromRemote = true;
            delete remote.stores[storeName];
        }
    }
    for (const [storeName, entries] of Object.entries(remote.stores)) {
        let cleaned = stripExcludedKeys(storeName, entries);
        if (storeName === SETTINGS_STORE) cleaned = redactSettingsStore(cleaned);
        if (!dropsFromRemote && cleaningRemoved(entries, cleaned)) dropsFromRemote = true;
        remote.stores[storeName] = cleaned;
    }

    const stores = {};
    const storeNames = new Set([...Object.keys(remote.stores), ...Object.keys(local?.stores || {})]);
    for (const storeName of storeNames) {
        const mine = local?.stores?.[storeName] || {};
        const theirs = remote.stores[storeName] || {};
        // A retired key only the gist still holds leaves it, its entries carried
        // in the keys its owner split it into (see `splitRetiredKey`)
        for (const key of Object.keys(theirs)) {
            if (Object.hasOwn(mine, key) || !mergeForKey(storeName, key)?.split) continue;
            if (splitRetiredKey(storeName, theirs, key)) dropsFromRemote = true;
        }
        const out = { ...theirs };
        // The upload context with the gist's keys in this store, as a pull's context carries them: a chunked
        // history's record fold reads the restore marks there, so a device still holding a deletion that another
        // device's restore overruled does not strip the restored row from the gist's copy
        const uploadContext = Object.freeze({
            ...UPLOAD_CONTEXT,
            download: theirs,
            sides: [mine, theirs],
            ...(cleanGist ? { cleanGist } : {}),
        });
        for (const [key, value] of Object.entries(mine)) {
            if (!Object.hasOwn(theirs, key)) {
                // The gist holds the map and no stamps for it (an older build pushed it): the map's fold writes the
                // stamps of the values kept. This device's own would mark a value the gist won as a default
                // nobody chose, and the next merge would let another device's default replace it
                if (
                    storeName === SETTINGS_STORE &&
                    key.startsWith(SETTING_STAMPS_PREFIX) &&
                    Object.hasOwn(theirs, key.slice(SETTING_STAMPS_PREFIX.length))
                ) {
                    continue;
                }
                out[key] = value;
                continue;
            }
            yield;
            if (storeName === SETTINGS_STORE && key.startsWith(SETTING_STAMPS_PREFIX)) continue;
            if (storeName === SETTINGS_STORE && key.startsWith('script_settingsMap')) {
                const stampKey = `${SETTING_STAMPS_PREFIX}${key}`;
                const folded = foldSettingsMap(
                    value,
                    theirs[key],
                    readStamps(mine[stampKey]),
                    readStamps(theirs[stampKey]),
                    true
                );
                out[key] = folded.value;
                if (folded.stamps && !Object.hasOwn(theirs, stampKey)) {
                    keepStampsOfEqualValues(folded.stamps, value, theirs[key], readStamps(mine[stampKey]));
                }
                if (folded.stamps) out[stampKey] = folded.stamps;
                else delete out[stampKey];
                continue;
            }
            // The gist moved nowhere since this device last exchanged it: this
            // device's copy is the newer one
            const registration = mergeForKey(storeName, key);
            // A stale copy from a build that does not raise the counter: whatever it holds that differs is old
            const mineMoved =
                Boolean(keepLocal?.(storeName, key)) ||
                keepMine(baselineId(storeName, key), value, theirs[key], exchanged, {
                    allowRestored: !registration,
                    storeName,
                    key,
                });
            // Whole, for a key with no fold. A key with one is still folded:
            // this device's copy may be trimmed to its own retention setting,
            // and taken whole it would delete from the gist history the other
            // device keeps — a device keeping 20 sessions, after a startup
            // pull of a gist holding 500, would upload its 20
            if (mineMoved && !registration) {
                out[key] = value;
                continue;
            }
            if (registration) {
                const foldContext = registration.companions ? { ...uploadContext, key } : uploadContext;
                try {
                    // This device as the base and the gist as the incoming side,
                    // the way every pull folds: whatever a fold cannot combine
                    // — a sort order, a direction, a tie — goes to the gist.
                    // The other way round, each device's scalar beat the
                    // gist's on every upload, the next device's beat that,
                    // and two devices traded one setting every interval.
                    // Except when only this device moved: then its side is the
                    // incoming one, so its newer scalars win as they did when
                    // it was taken whole, and the gist's entries stay.
                    // Uncapped: a fold that trims to this device's own retention
                    // setting would upload the trimmed copy and delete, from the
                    // gist, history the other device keeps (see UPLOAD_CONTEXT)
                    out[key] = mineMoved
                        ? registration.merge(theirs[key], value, foldContext)
                        : registration.merge(value, theirs[key], foldContext);
                } catch (error) {
                    console.error(
                        `[Sync] Merging ${storeName}/${key} for upload failed; keeping the gist's copy:`,
                        error
                    );
                    mergeFailed.push({ store: storeName, key, label: registration.label ?? `${storeName}/${key}` });
                }
                continue;
            }
        }
        // Stamps for a map only this device has came across with it above;
        // stamps the gist holds for a map it alone has stay with that map
        // An index rule reads the index the upload carries: a body it does not
        // name leaves the gist with the rest
        for (const key of retentionDrops(storeName, Object.keys(out), (name) => out[name])) {
            if (Object.hasOwn(theirs, key)) dropsFromRemote = true;
            delete out[key];
        }
        stores[storeName] = out;
        yield;
    }

    const externalKeys = externalKeyRecord();
    const text = yield* stringifyPayloadSteps({
        formatVersion: FORMAT_VERSION,
        exportedAt: new Date().toISOString(),
        syncScope: revisionFold ? uploadScope : (local?.syncScope ?? remote.syncScope ?? 'settings'),
        // Same place and form as `buildPayloadJSON` writes it, so equal content hashes equally
        ...(Object.keys(externalKeys).length > 0 ? { externalKeys } : {}),
        stores,
    });
    // Whether applying the result here would change anything — not whether
    // the gist differs from this device, which it does even when this device
    // won every difference. That case left a note that the gist held news,
    // and the next startup imported an identical payload, latched the stores
    // and asked for a reload over nothing.
    // Asked the way a local apply would fold, retention and all: entries this
    // device's own cap would drop on arrival are not news it can take
    yield;
    const remoteAdds = yield* addsToRemoteSteps(text, localText, { forUpload: false });
    return { text, remoteAdds, dropsFromRemote, mergeFailed };
}

/**
 * Whether this device's data holds anything the gist's does not.
 *
 * The loop guard for an automatic merge: after folding the gist into this
 * device, the result is sent back up only when it would add something. Two
 * plain comparisons both loop. Hashing the text does, because two devices that
 * agree on every value still write them in different orders. So does
 * comparing values, because a union keeps its base's order: each device's
 * merge of the same two lists comes out in its own order, each reads the
 * other's as different, and they push the one list back and forth for ever.
 *
 * So the question asked is the one that matters: folded INTO the gist's copy
 * the way the other device's pull will fold it, does this device's copy change
 * anything? A key with a registered merge is folded with that merge, gist side
 * as the base; any other key is compared by value (object keys sorted). A key
 * the gist lacks is new. Keys only the gist has add nothing from here, and
 * neither does a key a retention rule leaves out of both.
 *
 * A settings map's stamps are compared like any other key. A stamp that moved
 * with no value moving beside it still decides a later merge — a change back
 * to the value the gist already shows has to beat an earlier change elsewhere
 * — so it is news. The cost is one upload after each push from an older build,
 * which drops the stamps record from the gist.
 *
 * @param {string} localText - This device's payload, rebuilt after the merge
 * @param {string} remoteText - The gist's payload, as downloaded
 * @param {{forUpload?: boolean}} [options] - `forUpload` (the default) folds the way the upload does, with no
 *   retention cap; false folds the way a pull applies here, cap included — for asking whether a local apply
 *   would change anything
 * @param {boolean} [options.cleanGist=false] - As for {@link mergeForUpload}; what the upload would take out of the
 *   gist is then news too
 * @returns {boolean} True when pushing would change what the gist holds
 */
export function addsToRemote(localText, remoteText, options = {}) {
    return runSteps(addsToRemoteSteps(localText, remoteText, options));
}

/**
 * {@link addsToRemote}, handing the page a frame between keys: the same answer, for a caller on the page's
 * thread with a whole gist to weigh.
 * @param {string} localText - This device's payload
 * @param {string} remoteText - The gist's payload
 * @param {{forUpload?: boolean, cleanGist?: boolean}} [options] - As for `addsToRemote`
 * @returns {Promise<boolean>} True when pushing would change what the gist holds
 */
export function addsToRemoteSliced(localText, remoteText, options = {}) {
    return runStepsSliced(addsToRemoteSteps(localText, remoteText, options));
}

/**
 * The body of {@link addsToRemote}, yielding between units of work.
 * @param {string} localText - This device's payload
 * @param {string} remoteText - The gist's payload
 * @param {{forUpload?: boolean, cleanGist?: boolean}} [options] - As for `addsToRemote`
 * @returns {Generator<void, boolean>} Steps; returns the answer
 */
function* addsToRemoteSteps(localText, remoteText, { forUpload = true, cleanGist = false } = {}) {
    let local;
    let remote;
    try {
        local = (yield* parsePayloadSteps(localText))?.stores || {};
        yield;
        remote = (yield* parsePayloadSteps(remoteText))?.stores || {};
    } catch {
        return true;
    }
    yield;
    for (const [storeName, entries] of Object.entries(local)) {
        const theirs = remote[storeName] && typeof remote[storeName] === 'object' ? remote[storeName] : {};
        // A key outside its owner's retention window, over both sides' keys, is
        // one neither side keeps: not news, whichever side still holds it
        const outside = retentionDrops(storeName, [...Object.keys(entries || {}), ...Object.keys(theirs)], (key) =>
            Object.hasOwn(entries || {}, key) ? entries[key] : theirs[key]
        );
        // One for the store, as an upload's: folds of keys that read each other can share what they work out from it
        const sides = [entries, theirs];
        for (const [key, value] of Object.entries(entries || {})) {
            if (outside.has(key)) continue;
            if (!Object.hasOwn(theirs, key)) return true;
            yield;
            const registration = mergeForKey(storeName, key);
            let folded = value;
            if (registration) {
                // The same companions the upload's fold reads: judged without them this would see news in a session
                // the gist has as deleted, and push for ever
                const beside = registration.companions ? { key, sides } : null;
                try {
                    // Folded the way the gist takes an upload, or — asked of a
                    // local apply — the way a pull here would fold it
                    folded = forUpload
                        ? registration.merge(
                              theirs[key],
                              value,
                              beside ? { ...UPLOAD_CONTEXT, ...beside, cleanGist } : UPLOAD_CONTEXT
                          )
                        : registration.foldPull(theirs[key], value, { download: entries, ...beside });
                } catch {
                    folded = value;
                }
            }
            // A fold that handed back the gist's own copy changed nothing in it
            if (folded === theirs[key]) continue;
            if (stableStringify(folded) !== stableStringify(theirs[key])) return true;
        }
    }
    return false;
}

/**
 * Whether replacing the gist with this device's payload would cut a history this
 * device deliberately keeps shorter: a registered key whose fold caps by a device-local
 * setting (a device keeping 20 sessions against a gist holding 500). Asked of a pressed
 * Push, which overwrites by design, so the player can be told before it happens.
 *
 * A key counts only when the fold of the gist onto this device's copy comes out different
 * as an upload (no cap) than with the default, capped context. A fold with no
 * context-dependent cap never reports, whatever else differs between the copies
 * (compaction, a stale same-day row, normalization).
 *
 * @param {string} localText - This device's payload
 * @param {string} remoteText - The gist's payload, as downloaded
 * @returns {boolean} True when the gist holds history this device's copy lacks
 */
export function pushTrimsRegisteredKeys(localText, remoteText) {
    return trimmedRegisteredKeys(localText, remoteText).length > 0;
}

/**
 * Which registered keys a push replacing the gist would cut: the same test as
 * {@link pushTrimsRegisteredKeys}, naming each key so the question can say what
 * GitHub holds more of and a trace can show which key raised it.
 *
 * @param {string} localText - This device's payload
 * @param {string} remoteText - The gist's payload, as downloaded
 * @returns {Array<{store: string, key: string, label: string}>} The keys the gist holds more of, with the
 *   registration's label
 */
export function trimmedRegisteredKeys(localText, remoteText) {
    let local;
    let remote;
    try {
        local = JSON.parse(localText)?.stores || {};
        remote = JSON.parse(remoteText)?.stores || {};
    } catch {
        return [];
    }
    const trimmed = [];
    for (const [storeName, theirs] of Object.entries(remote)) {
        if (!theirs || typeof theirs !== 'object' || !local[storeName]) continue;
        const mine = local[storeName];
        for (const [key, theirValue] of Object.entries(theirs)) {
            const registration = mergeForKey(storeName, key);
            // Opt-in: only a registration that says it caps by this device's own setting can report a trim.
            // A generic "uncapped differs from capped" test misfires on folds that stamp a time, mutate
            // their inputs or order unstably
            if (!registration?.capsLocally) continue;
            try {
                const mineValue = Object.hasOwn(mine, key) ? mine[key] : undefined;
                // Deep clones into every call so a fold that mutates its inputs cannot skew the comparison
                const fold = (context) => registration.merge(clone(mineValue), clone(theirValue), context);
                const uncapped = fold(UPLOAD_CONTEXT);
                // The gist must hold something this device's copy lacks, else a push loses nothing. This
                // device's copy folded onto itself is the baseline, so normalization is not read as news
                const alone = registration.merge(clone(mineValue), clone(mineValue), UPLOAD_CONTEXT);
                if (stableStringify(uncapped) === stableStringify(alone)) continue;
                // ...and this device's own cap must be what would drop it
                const capped = fold(undefined);
                if (stableStringify(uncapped) !== stableStringify(capped)) {
                    trimmed.push({ store: storeName, key, label: registration.label });
                }
            } catch {
                // A fold that throws is not evidence of a trim
            }
        }
    }
    return trimmed;
}

/**
 * A deep copy of a JSON value (undefined stays undefined).
 * @param {*} value - Any JSON value
 * @returns {*} An independent copy
 */
function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * JSON with every object's keys in sorted order, so equal values serialize equally.
 * @param {*} value - Any JSON value
 * @returns {string} Canonical text
 */
function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        const keys = Object.keys(value)
            .filter((key) => value[key] !== undefined)
            .sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/**
 * A cheap content fingerprint, used to answer "has anything changed since the
 * last push?" without keeping a second copy of the payload around.
 *
 * FNV-1a: not a cryptographic hash and not meant to be. The consequence of a
 * collision is one skipped auto-push, which the next interval corrects.
 *
 * @param {string} text - Text to fingerprint
 * @returns {string} Hex digest
 */
export function hashPayload(text) {
    return hashDigest(hashRange(text, 0, text.length, FNV_OFFSET_BASIS));
}

/** FNV-1a's starting value */
const FNV_OFFSET_BASIS = 0x811c9dc5;

/** How many characters of a payload are hashed between looks at the clock */
const HASH_RANGE_CHARS = 1 << 20;

/**
 * Carry a hash over part of a text.
 * @param {string} text - The text
 * @param {number} from - First index
 * @param {number} to - Index to stop before
 * @param {number} start - The hash so far
 * @returns {number} The hash after this part
 */
function hashRange(text, from, to, start) {
    let hash = start;
    for (let index = from; index < to; index += 1) {
        hash ^= text.charCodeAt(index);
        // FNV prime, via shifts so the multiply stays in 32-bit range
        hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
    }
    return hash;
}

/** A hash as its hex digest */
const hashDigest = (hash) => hash.toString(16).padStart(8, '0');

/**
 * Hash a payload by its CONTENT, ignoring the `exportedAt` stamp.
 *
 * The payload text embeds the moment it was built, so hashing the raw text
 * makes every build look different: the auto-push's "unchanged, skip" never
 * fired, and worse, the hash remembered after a pull (the remote text, with
 * the remote's stamp) could never equal a local rebuild — so every later pull
 * read "this device has changed", raised the conflict dialog even from the
 * silent startup pull, and the unanswered modal held the sync busy for days.
 *
 * @param {string} text - Payload text as produced by `buildPayloadJSON()`
 * @returns {string} Hash of the payload with its `exportedAt` removed
 */
export function contentHash(text) {
    return hashPayload(String(text).replace(/"exportedAt":"[^"]*",/, ''));
}

/**
 * {@link contentHash}, handing the page a frame as it goes: the same digest. A string cannot change under it.
 * @param {string} text - Payload text as produced by `buildPayloadJSON()`
 * @returns {Promise<string>} Hash of the payload with its `exportedAt` removed
 */
export async function contentHashSliced(text) {
    const body = String(text).replace(/"exportedAt":"[^"]*",/, '');
    const slice = createSlicer();
    let hash = FNV_OFFSET_BASIS;
    for (let from = 0; from < body.length; from += HASH_RANGE_CHARS) {
        hash = hashRange(body, from, Math.min(from + HASH_RANGE_CHARS, body.length), hash);
        await slice();
    }
    return hashDigest(hash);
}

/**
 * The `exportedAt` of a payload without parsing the whole thing.
 *
 * A full-scope payload can be megabytes; `JSON.parse` on it just to read one
 * timestamp is the sort of thing that makes a startup check feel like a freeze.
 *
 * @param {string} json - Payload text
 * @returns {string|null} ISO timestamp, or null when it is not there
 */
export function readExportedAt(json) {
    const match = /"exportedAt"\s*:\s*"([^"]+)"/.exec(json.slice(0, 512));
    return match ? match[1] : null;
}

export default {
    buildPayloadJSON,
    applyPayload,
    mergeForUpload,
    wholeKeyHashes,
    exchangeBaseline,
    registeredKeysDiverge,
    pushTrimsRegisteredKeys,
    trimmedRegisteredKeys,
    restampRestoredSettings,
    addsToRemote,
    hashPayload,
    readExportedAt,
    redactSettingsStore,
};
